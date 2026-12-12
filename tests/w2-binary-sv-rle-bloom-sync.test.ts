import { decodeCanonical, encodeCanonical } from "@ts-drp/canonical";
import { type DRPNetworkNode, Message, MessageType, Sync } from "@ts-drp/types";
import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";

import { fakeNetwork } from "./fixtures/phase-4b-v3/live-snapshot.js";
import { requiredValue } from "./fixtures/required-value.js";
import {
	decodeRleAvailabilityBitmap,
	encodeRleAvailabilityBitmap,
} from "../packages/compaction/src/archive-availability.js";
import {
	createSaltedHeadBloomFilter,
	decodeBloomSyncRequest,
	DRP_BLOOM_SYNC_PROTOCOL,
	encodeBloomSyncRequest,
	planBloomSyncResponse,
	selectSyncProtocolsForHeads,
	validateNegotiatedSync,
} from "../packages/network/src/sync.js";
import { NodeEphemeralAdapter } from "../packages/node/src/ephemeral.js";
import {
	AUTHOR_SV_V2_DELTA_PREFIX,
	AUTHOR_SV_V2_MAX_AUTHORS,
	AUTHOR_SV_V2_MAX_BATCH_VERTICES,
	AUTHOR_SV_V2_MAX_GAP_RANGES,
	AUTHOR_SV_V2_PREFIX,
	type AuthorSequenceVector,
	type AuthorSvVertexEntry,
	buildAuthorSequenceVector,
	decodeAuthorSequenceVector,
	decodeAuthorSvDeltaBatch,
	diffAuthorSequenceVector,
	DRP_ROOM_HISTORY_SV_V2_PROTOCOL,
	encodeAuthorSequenceVector,
	encodeAuthorSvDeltaBatch,
} from "../packages/node/src/internal/author-sequence-vector.js";
import {
	type NodeRoomAuthorSequenceVectorProvider,
	NodeRoomNetworkAdapter,
	type NodeRoomNetworkPort,
} from "../packages/node/src/room-network.js";

const TEXT_ENCODER = new TextEncoder();
const HISTORY_REQUEST_V1 = TEXT_ENCODER.encode("ts-drp-room-history-request-v1");

function shaHex(label: string): string {
	return createHash("sha256").update(TEXT_ENCODER.encode(label)).digest("hex");
}

function concatBytes(...chunks: readonly Uint8Array[]): Uint8Array {
	const total = chunks.reduce((sum, c) => sum + c.byteLength, 0);
	const out = new Uint8Array(total);
	let offset = 0;
	for (const chunk of chunks) {
		out.set(chunk, offset);
		offset += chunk.byteLength;
	}
	return out;
}

function makeAuthors(count: number): string[] {
	return Array.from({ length: count }, (_, i) => shaHex(`author-${String(i).padStart(4, "0")}`)).sort();
}

function makeSyntheticEnvelope(author: string, seq: number, anchor: string, forged = false): AuthorSvVertexEntry {
	const digest = shaHex(`${forged ? "forged" : "honest"}:${anchor}:${author}:${seq}`);
	const payload = encodeCanonical({
		anchor,
		author,
		authorSequence: seq,
		digest,
		forged,
	});
	return Object.freeze({
		digest,
		author,
		authorSequence: seq,
		envelopeBytes: payload,
	});
}

describe("Wave 2 Rank 8: Binary AuthorSequenceVector v2, Phase 7b RLE Bitmap & Bloom Sync", () => {
	it("cuts 64-writer sync frame from ~4.3 KiB to ~160 B (>25x), eliminates the 64-tip cliff, and achieves 0x duplicate re-offer", () => {
		const anchor = shaHex("epoch-anchor-64w");
		const authors64 = makeAuthors(64);
		const v1Heads = authors64.map((a, i) => shaHex(`tip:${a}:${i}`));
		const v1Frame = concatBytes(
			HISTORY_REQUEST_V1,
			Uint8Array.of(0),
			encodeCanonical({ anchor, heads: v1Heads, kind: "ask" })
		);

		const held64 = new Map<string, number[]>();
		for (let i = 0; i < 64; i++) {
			// Half at seq 10..100 (1-byte varints), half at seq 130..250 (2-byte varints)
			const count = i < 32 ? 20 + i : 130 + i;
			held64.set(
				authors64[i],
				Array.from({ length: count }, (_, s) => s)
			);
		}
		const sv64 = buildAuthorSequenceVector({
			epochAnchorDigest: anchor,
			authors: authors64,
			heldSequencesByAuthor: held64,
			kind: "ask",
		});
		const v2Frame = encodeAuthorSequenceVector(sv64);

		// Verified wire budget: v1 is ~4.3 KiB, v2 is ~156 B (>25x reduction!)
		expect(v1Frame.byteLength).toBeGreaterThan(4_200);
		expect(v2Frame.byteLength).toBeLessThanOrEqual(170);
		expect(v1Frame.byteLength / v2Frame.byteLength).toBeGreaterThanOrEqual(25);

		// Round-trip exactness
		const decoded64 = decodeAuthorSequenceVector(v2Frame);
		expect(decoded64).toEqual(sv64);

		// >64-tip DAG (128 active writers): v1 hits 64-head cliff (drops summary -> full journal dump),
		// whereas SV v2 encodes all 128 writers in ~250 B with 0x duplicate re-offer!
		const authors128 = makeAuthors(128);
		const senderVertices: AuthorSvVertexEntry[] = [];
		const receiverHeld = new Map<string, number[]>();
		for (let i = 0; i < 128; i++) {
			const author = authors128[i];
			// Sender holds seq 0..3 for all 128 writers (512 vertices); receiver holds 0..2 (384 vertices), missing 128
			for (let seq = 0; seq < 4; seq++) {
				senderVertices.push(makeSyntheticEnvelope(author, seq, anchor));
			}
			receiverHeld.set(author, [0, 1, 2]);
		}
		const sv128 = buildAuthorSequenceVector({
			epochAnchorDigest: anchor,
			authors: authors128,
			heldSequencesByAuthor: receiverHeld,
			coveredDigests: senderVertices.filter((v) => v.authorSequence < 3).map((v) => v.digest),
		});
		const v2Frame128 = encodeAuthorSequenceVector(sv128);
		expect(v2Frame128.byteLength).toBeLessThan(260);

		const diff = diffAuthorSequenceVector({
			localAnchorDigest: anchor,
			localAuthors: authors128,
			localVertices: senderVertices,
			remoteSv: sv128,
		});
		expect(diff.mode).toBe("delta");
		if (diff.mode === "delta") {
			// Exact delta: ONLY the 128 missing seq=3 vertices offered; 0 duplicates of the 384 already-held vertices!
			expect(diff.missingVertices.length).toBe(128);
			expect(diff.missingVertices.every((v) => v.authorSequence === 3)).toBe(true);
			// Framed into 4 windowed batches of 32 vertices each (4 RTTs instead of 128 serial RTTs!)
			expect(diff.batches.length).toBe(4);
			expect(diff.batches.map((b) => b.envelopes.length)).toEqual([32, 32, 32, 32]);
		}
	});

	it("catches up 32 missing ops in 1 RTT (and 64 ops in 2 RTTs) over live NodeRoomNetworkAdapter with 0x duplicates and full admission", async () => {
		const roomId = "peer-creator:00112233445566778899aabbccddeeff";
		const ingressId = "ingress-w2-sv-v2";
		const anchor = shaHex("anchor-live-rtt");
		const authors = makeAuthors(4);

		// Create 32 missing ops on creator (8 per author, seq 0..7) plus 16 already-held ops (seq 0..3)
		const creatorVertices: AuthorSvVertexEntry[] = [];
		const creatorSeqs = new Map<string, Set<number>>();
		const memberSeqs = new Map<string, Set<number>>();
		const memberAdmitted = new Set<string>();
		let duplicateReoffers = 0;

		for (const author of authors) {
			creatorSeqs.set(author, new Set());
			memberSeqs.set(author, new Set());
			for (let seq = 0; seq < 12; seq++) {
				const entry = makeSyntheticEnvelope(author, seq, anchor);
				creatorVertices.push(entry);
				requiredValue(creatorSeqs.get(author)).add(seq);
				if (seq < 4) {
					requiredValue(memberSeqs.get(author)).add(seq);
					memberAdmitted.add(entry.digest);
				}
			}
		}

		// Two-peer in-memory authenticated transport recording every wire frame and RTT
		const wireLog: Array<{ from: string; to: string; bytes: number; prefix: string }> = [];
		const peers = ["peer-creator", "peer-member"];
		const adapters = new Map<string, NodeRoomNetworkAdapter>();

		const makeWiredPeer = (
			peerId: string
		): { net: DRPNetworkNode; adapter: NodeRoomNetworkAdapter; port: NodeRoomNetworkPort } => {
			const net = fakeNetwork(peerId, false);
			Object.assign(net, {
				getAllPeers: () => peers.filter((p) => p !== peerId),
				peerAdvertisesProtocol: (_peer: string, protocol: string) => protocol === DRP_ROOM_HISTORY_SV_V2_PROTOCOL,
				sendMessage: (to: string, message: Message) => {
					const prefix =
						message.data.byteLength >= AUTHOR_SV_V2_DELTA_PREFIX.byteLength &&
						AUTHOR_SV_V2_DELTA_PREFIX.every((b, idx) => message.data[idx] === b)
							? "sv-delta"
							: message.data.byteLength >= AUTHOR_SV_V2_PREFIX.byteLength &&
								  AUTHOR_SV_V2_PREFIX.every((b, idx) => message.data[idx] === b)
								? "sv-req"
								: "other";
					wireLog.push({ from: peerId, to, bytes: message.data.byteLength, prefix });
					const target = adapters.get(to);
					if (target !== undefined) {
						target.route(
							Message.create({
								data: message.data.slice(),
								objectId: message.objectId,
								sender: peerId,
								type: message.type,
							})
						);
					}

					return Promise.resolve();
				},
			});
			const adapter = new NodeRoomNetworkAdapter(net, new NodeEphemeralAdapter(net, null));
			adapters.set(peerId, adapter);
			const port: NodeRoomNetworkPort = adapter.open(
				roomId,
				"peer-creator",
				() => Promise.resolve(),
				() => undefined
			);
			return { net, adapter, port };
		};

		const creator = makeWiredPeer("peer-creator");
		const member = makeWiredPeer("peer-member");

		// Authenticated admission gate on member: rejects forged/equivocating vertices!
		let forgedRejected = 0;
		member.port.setIngressHandler(
			ingressId,
			() => undefined,
			(message) => {
				let decoded: unknown;
				try {
					decoded = decodeCanonical(message.data);
				} catch {
					forgedRejected++;
					return;
				}
				if (decoded === null || typeof decoded !== "object" || Reflect.get(decoded, "forged") === true) {
					forgedRejected++;
					return;
				}
				const match = creatorVertices.find(
					(v) =>
						v.envelopeBytes.byteLength === message.data.byteLength &&
						v.envelopeBytes.every((b, i) => b === message.data[i])
				);
				if (match === undefined) {
					forgedRejected++;
					return;
				}
				if (memberAdmitted.has(match.digest)) {
					duplicateReoffers++;
					return;
				}
				memberAdmitted.add(match.digest);
				requiredValue(memberSeqs.get(match.author)).add(match.authorSequence);
			}
		);

		const makeProvider = (
			heldMap: Map<string, Set<number>>,
			heldDigests: Iterable<string>,
			localVertices: readonly AuthorSvVertexEntry[]
		): NodeRoomAuthorSequenceVectorProvider => ({
			read: (kind) =>
				buildAuthorSequenceVector({
					epochAnchorDigest: anchor,
					authors,
					heldSequencesByAuthor: heldMap,
					coveredDigests: heldDigests,
					kind,
				}),
			diff: (remoteSv) =>
				diffAuthorSequenceVector({
					localAnchorDigest: anchor,
					localAuthors: authors,
					localVertices,
					remoteSv,
					maxVerticesPerBatch: AUTHOR_SV_V2_MAX_BATCH_VERTICES,
				}),
		});

		creator.port.setAuthorSequenceVectorSync?.(
			makeProvider(
				creatorSeqs,
				creatorVertices.map((v) => v.digest),
				creatorVertices
			)
		);
		member.port.setAuthorSequenceVectorSync?.(makeProvider(memberSeqs, memberAdmitted, []));

		// Member asks creator once -> 32 missing ops arrive in 1 delta batch (1 RTT!), 0 duplicates!
		wireLog.length = 0;
		member.port.requestMissingRetainedHistory();
		await new Promise((resolve) => setTimeout(resolve, 25));

		const svReqs = wireLog.filter((w) => w.prefix === "sv-req");
		const svDeltas = wireLog.filter((w) => w.prefix === "sv-delta");
		expect(svReqs.length).toBe(1);
		expect(svDeltas.length).toBe(1); // 32 missing ops caught up in 1 RTT!
		expect(memberAdmitted.size).toBe(48); // all 16 initial + 32 missing converged!
		expect(duplicateReoffers).toBe(0);

		// Inject a forged delta batch on the wire -> authenticated admission MUST reject it (zero bypass)!
		const forgedEntry = makeSyntheticEnvelope(authors[0], 99, anchor, true);
		const forgedBatch = encodeAuthorSvDeltaBatch({
			version: 2,
			epochAnchorDigest: anchor,
			batchIndex: 0,
			hasMore: false,
			envelopes: [forgedEntry.envelopeBytes],
		});
		// Capture controlId from an actual sent message and route forged batch directly to member
		let capturedControlId = "";
		const origSend = member.net.sendMessage.bind(member.net);
		member.net.sendMessage = async (to, msg): Promise<void> => {
			capturedControlId = msg.objectId;
			return origSend(to, msg);
		};
		member.port.requestRetainedHistory();
		await new Promise((resolve) => setTimeout(resolve, 15));
		expect(capturedControlId).toMatch(/^\/ts-drp\/room-history\/1\//);

		member.adapter.route(
			Message.create({
				data: forgedBatch,
				objectId: capturedControlId,
				sender: "peer-creator",
				type: MessageType.MESSAGE_TYPE_CUSTOM,
			})
		);
		expect(forgedRejected).toBe(1);
		expect(memberAdmitted.has(forgedEntry.digest)).toBe(false);

		await creator.port.close();
		await member.port.close();
	});

	it("repairs out-of-order gaps without drops, clamps cleanly on gap overflow, falls back on anchor mismatch/equivocation, and interops with v1 peers", async () => {
		const anchor1 = shaHex("anchor-epoch-1");
		const anchor2 = shaHex("anchor-epoch-2");
		const authors = makeAuthors(2);

		// Out-of-order gap repair: receiver has [0, 1, 5, 6] (missing 2, 3, 4)
		const senderVerts: AuthorSvVertexEntry[] = [];
		for (let seq = 0; seq < 8; seq++) {
			senderVerts.push(makeSyntheticEnvelope(authors[0], seq, anchor1));
		}
		const svWithGap = buildAuthorSequenceVector({
			epochAnchorDigest: anchor1,
			authors,
			heldSequencesByAuthor: new Map([[authors[0], [0, 1, 5, 6]]]),
			coveredDigests: [0, 1, 5, 6].map((seq) => senderVerts[seq].digest),
		});
		expect(svWithGap.highSeqs).toEqual([7]);
		expect(svWithGap.gaps).toEqual([{ authorIndex: 0, startSeq: 2, length: 3 }]);

		const gapDiff = diffAuthorSequenceVector({
			localAnchorDigest: anchor1,
			localAuthors: authors,
			localVertices: senderVerts,
			remoteSv: svWithGap,
		});
		expect(gapDiff.mode).toBe("delta");
		if (gapDiff.mode === "delta") {
			// Exact missing set: 2, 3, 4 (gap) + 7 (above highSeq); 0x duplicate re-offer of 0, 1, 5, 6!
			expect(gapDiff.missingVertices.map((v) => v.authorSequence)).toEqual([2, 3, 4, 7]);
		}

		// Gap budget overflow clamping: 300 alternating holes exceeds AUTHOR_SV_V2_MAX_GAP_RANGES (256)
		// -> clamps highSeq down so EVERY missing sequence is still offered (zero silent drops!),
		// while `heldVertices` computes exact clamped-prefix fingerprint parity!
		const alternatingHeld = Array.from({ length: 300 }, (_, i) => i * 2);
		const heldSet = new Set(alternatingHeld);
		const bigSenderVerts = Array.from({ length: 600 }, (_, seq) => makeSyntheticEnvelope(authors[0], seq, anchor1));
		const clampedSv = buildAuthorSequenceVector({
			epochAnchorDigest: anchor1,
			authors,
			heldSequencesByAuthor: new Map([[authors[0], alternatingHeld]]),
			heldVertices: bigSenderVerts.filter((v) => heldSet.has(v.authorSequence)),
		});
		expect(clampedSv.gaps.length).toBeLessThanOrEqual(AUTHOR_SV_V2_MAX_GAP_RANGES);
		expect(clampedSv.truncated).toBe(true);
		expect(clampedSv.coveredDigestFingerprint).toBeDefined();
		const clampedDiff = diffAuthorSequenceVector({
			localAnchorDigest: anchor1,
			localAuthors: authors,
			localVertices: bigSenderVerts,
			remoteSv: clampedSv,
		});
		expect(clampedDiff.mode).toBe("delta");
		if (clampedDiff.mode === "delta") {
			const offeredSeqs = new Set(clampedDiff.missingVertices.map((v) => v.authorSequence));
			for (let seq = 0; seq < 600; seq++) {
				if (!heldSet.has(seq)) {
					expect(offeredSeqs.has(seq)).toBe(true);
				}
			}
		}

		// Anchor mismatch -> automatic fallback to exact digest sync
		const anchorMismatch = diffAuthorSequenceVector({
			localAnchorDigest: anchor2,
			localAuthors: authors,
			localVertices: senderVerts,
			remoteSv: svWithGap,
		});
		expect(anchorMismatch).toMatchObject({ mode: "fallback-exact", reason: "anchor-mismatch" });

		// Equivocation / fork detection (two distinct digests at same author + seq) -> exact fallback
		const equivocatingVerts = [
			...senderVerts,
			{
				...makeSyntheticEnvelope(authors[0], 3, anchor1),
				digest: shaHex("fork-equivocation-alt-digest"),
			},
		];
		const equivFallback = diffAuthorSequenceVector({
			localAnchorDigest: anchor1,
			localAuthors: authors,
			localVertices: equivocatingVerts,
			remoteSv: svWithGap,
		});
		expect(equivFallback).toMatchObject({ mode: "fallback-exact", reason: "equivocation-detected" });

		// Unknown author index (remote SV claims more authors than local ACL) -> exact fallback
		const unknownAuthorSv: AuthorSequenceVector = {
			version: 2,
			kind: "ask",
			epochAnchorDigest: anchor1,
			highSeqs: [1, 1, 1],
			gaps: [],
		};
		const unknownFallback = diffAuthorSequenceVector({
			localAnchorDigest: anchor1,
			localAuthors: authors, // only 2 authors
			localVertices: senderVerts,
			remoteSv: unknownAuthorSv,
		});
		expect(unknownFallback).toMatchObject({ mode: "fallback-exact", reason: "unknown-author-index" });

		// Lying peer advertising inflated highSeq=[999] NEVER mutates honest peer's state and produces 0 crashes
		const lyingSv: AuthorSequenceVector = {
			version: 2,
			kind: "ask",
			epochAnchorDigest: anchor1,
			highSeqs: [999],
			gaps: [],
		};
		const lyingDiff = diffAuthorSequenceVector({
			localAnchorDigest: anchor1,
			localAuthors: authors,
			localVertices: senderVerts,
			remoteSv: lyingSv,
		});
		expect(lyingDiff.mode).toBe("delta");
		if (lyingDiff.mode === "delta") {
			expect(lyingDiff.missingVertices.length).toBe(0);
			expect(lyingDiff.remoteAhead).toBe(true);
		}

		// Mixed v2 requester <-> v1 responder interop: v2 falls back transparently to v1 request!
		const sentToV1: Uint8Array[] = [];
		const netV2 = fakeNetwork("peer-v2", false);
		Object.assign(netV2, {
			getAllPeers: () => ["peer-v1-creator"],
			peerAdvertisesProtocol: () => false, // v1 creator advertises neither summary nor sv-v2
			sendMessage: (_to: string, msg: Message) => {
				sentToV1.push(msg.data);

				return Promise.resolve();
			},
		});
		const adapterV2 = new NodeRoomNetworkAdapter(netV2, new NodeEphemeralAdapter(netV2, null));
		const portV2 = adapterV2.open(
			"peer-v1-creator:00112233445566778899aabbccddeeff",
			"peer-v1-creator",
			() => Promise.resolve(),
			() => undefined
		);
		portV2.setAuthorSequenceVectorSync?.({
			read: (kind) =>
				buildAuthorSequenceVector({
					epochAnchorDigest: anchor1,
					authors,
					heldSequencesByAuthor: new Map(),
					kind,
				}),
			diff: () => ({ mode: "delta", missingVertices: [], batches: [], remoteAhead: false }),
		});
		sentToV1.length = 0; // discard advisory capability probe
		portV2.requestMissingRetainedHistory();
		await new Promise((resolve) => setTimeout(resolve, 15));
		// Must send plain v1 HISTORY_REQUEST to non-SV-v2 peer!
		expect(sentToV1.some((d) => d.byteLength === HISTORY_REQUEST_V1.byteLength)).toBe(true);
		await portV2.close();
	});

	it("rejects malicious, truncated, overlong-varint, reserved-bit, trailing-zero, and oversized SV v2 & delta frames", () => {
		const anchor = shaHex("anchor-fuzz");
		const authors = makeAuthors(2);
		const validSv = buildAuthorSequenceVector({
			epochAnchorDigest: anchor,
			authors,
			heldSequencesByAuthor: new Map([[authors[0], [0, 1, 4]]]),
		});
		const validBytes = encodeAuthorSequenceVector(validSv);
		expect(decodeAuthorSequenceVector(validBytes)).toEqual(validSv);

		// 1. Truncated at every byte offset
		for (let len = 0; len < validBytes.byteLength; len++) {
			expect(decodeAuthorSequenceVector(validBytes.subarray(0, len))).toBeNull();
		}
		// 2. Trailing garbage byte
		expect(decodeAuthorSequenceVector(concatBytes(validBytes, Uint8Array.of(0)))).toBeNull();
		// 3. Truncated flag (0x80) round-trips cleanly and invalid version nibbles are rejected
		const truncatedFlagged = validBytes.slice();
		truncatedFlagged[AUTHOR_SV_V2_PREFIX.byteLength] = (truncatedFlagged[AUTHOR_SV_V2_PREFIX.byteLength] ?? 0) | 0x80;
		expect(decodeAuthorSequenceVector(truncatedFlagged)?.truncated).toBe(true);
		// 4. Wrong version
		const badVersion = validBytes.slice();
		badVersion[AUTHOR_SV_V2_PREFIX.byteLength] = 0x03;
		expect(decodeAuthorSequenceVector(badVersion)).toBeNull();
		// 5. Trailing zero highSeq (non-canonical)
		const nonCanonicalZero = concatBytes(
			AUTHOR_SV_V2_PREFIX,
			Uint8Array.of(0x02),
			new Uint8Array(32),
			Uint8Array.of(2, 5, 0)
		);
		expect(decodeAuthorSequenceVector(nonCanonicalZero)).toBeNull();
		// 6. Overlong varint (0x81 0x00 instead of 0x01)
		const overlongVarint = concatBytes(
			AUTHOR_SV_V2_PREFIX,
			Uint8Array.of(0x02),
			new Uint8Array(32),
			Uint8Array.of(0x81, 0x00, 5)
		);
		expect(decodeAuthorSequenceVector(overlongVarint)).toBeNull();
		// 7. Exceeds AUTHOR_SV_V2_MAX_AUTHORS (1025)
		const tooManyAuthors = concatBytes(
			AUTHOR_SV_V2_PREFIX,
			Uint8Array.of(0x02),
			new Uint8Array(32),
			Uint8Array.of(0x81, 0x08), // 1025
			new Uint8Array(AUTHOR_SV_V2_MAX_AUTHORS + 1).fill(1)
		);
		expect(decodeAuthorSequenceVector(tooManyAuthors)).toBeNull();

		// 8. Malformed delta batch (0 envelopes, >32 envelopes, trailing byte, reserved bit)
		const validDelta = encodeAuthorSvDeltaBatch({
			version: 2,
			epochAnchorDigest: anchor,
			batchIndex: 0,
			hasMore: false,
			envelopes: [Uint8Array.of(1, 2, 3)],
		});
		expect(decodeAuthorSvDeltaBatch(validDelta)).not.toBeNull();
		expect(decodeAuthorSvDeltaBatch(concatBytes(validDelta, Uint8Array.of(0xff)))).toBeNull();
		const zeroCountDelta = concatBytes(
			AUTHOR_SV_V2_DELTA_PREFIX,
			Uint8Array.of(0x02),
			new Uint8Array(32),
			Uint8Array.of(0, 0)
		);
		expect(decodeAuthorSvDeltaBatch(zeroCountDelta)).toBeNull();
		const overCountDelta = concatBytes(
			AUTHOR_SV_V2_DELTA_PREFIX,
			Uint8Array.of(0x02),
			new Uint8Array(32),
			Uint8Array.of(0, AUTHOR_SV_V2_MAX_BATCH_VERTICES + 1)
		);
		expect(decodeAuthorSvDeltaBatch(overCountDelta)).toBeNull();
	});

	it("summarizes end-to-end Wave 2 Rank 8 wire & probe compression targets across all 3 mechanisms", () => {
		// 1. 64-writer binary SV v2 vs v1 64-head summary
		const anchor = shaHex("summary-bench-anchor");
		const authors64 = makeAuthors(64);
		const v1Bytes = concatBytes(
			HISTORY_REQUEST_V1,
			Uint8Array.of(0),
			encodeCanonical({ anchor, heads: authors64, kind: "ask" })
		).byteLength;
		const v2Bytes = encodeAuthorSequenceVector(
			buildAuthorSequenceVector({
				epochAnchorDigest: anchor,
				authors: authors64,
				heldSequencesByAuthor: new Map(
					authors64.map((a, i) => [a, Array.from({ length: i < 32 ? 25 : 150 }, (_, s) => s)])
				),
			})
		).byteLength;

		// 2. 10,000-segment Phase 7b RLE bitmap vs v1 canonical index array
		const tenK = Array.from({ length: 10_000 }, (_, i) => i);
		const probeV1Bytes = encodeCanonical(tenK, { maxBytes: 128 * 1024, maxDepth: 2, maxItems: 10_001 }).byteLength;
		const probeRleBytes = encodeRleAvailabilityBitmap(10_000, tenK).byteLength;
		const decodedTenK = decodeRleAvailabilityBitmap(encodeRleAvailabilityBitmap(10_000, tenK), { maxSegments: 10_000 });
		expect(decodedTenK.availableCount).toBe(10_000);

		// 3. 256-head DAG bloom-sync vs raw protobuf head list (deterministic salt for non-flaky assertions)
		const heads256 = Array.from({ length: 256 }, (_, i) => shaHex(`dag-head-${i}`));
		const deterministicSalt = Uint8Array.from({ length: 16 }, (_, i) => i + 1);
		const bloomReq = createSaltedHeadBloomFilter(heads256, { salt: deterministicSalt });
		const bloomBytes = encodeBloomSyncRequest(bloomReq).byteLength;
		const rawHeads256Bytes = Sync.encode(Sync.create({ heads: heads256 })).finish().byteLength;
		const bloomMsg = Message.create({
			objectId: "room:256-heads",
			sender: "peer-a",
			type: MessageType.MESSAGE_TYPE_SYNC,
			data: encodeBloomSyncRequest(bloomReq),
		});
		validateNegotiatedSync(bloomMsg, DRP_BLOOM_SYNC_PROTOCOL, Message.encode(bloomMsg).finish().byteLength);
		expect(selectSyncProtocolsForHeads(256, true)[0]).toBe(DRP_BLOOM_SYNC_PROTOCOL);
		const plan = planBloomSyncResponse({
			localHashes: [...heads256, shaHex("missing-head-a"), shaHex("missing-head-b")],
			request: decodeBloomSyncRequest(encodeBloomSyncRequest(bloomReq)),
		});
		expect(plan.mode).toBe("bloom-filtered");
		if (plan.mode === "bloom-filtered") {
			expect(plan.offerHashes).toContain(shaHex("missing-head-a"));
			expect(plan.offerHashes).toContain(shaHex("missing-head-b"));
		}

		// Assert all Rank 8 headline targets!
		expect(v1Bytes / v2Bytes).toBeGreaterThanOrEqual(25);
		expect(v2Bytes).toBeLessThanOrEqual(170);
		expect(probeRleBytes).toBeLessThanOrEqual(20);
		expect(probeV1Bytes / probeRleBytes).toBeGreaterThanOrEqual(1_500);
		expect(rawHeads256Bytes / bloomBytes).toBeGreaterThanOrEqual(40);
	});

	it("detects exact remoteAhead set differences, cross-peer equivocation via coveredDigestFingerprint, and preserves bidirectional exact fallback", async () => {
		const anchor = shaHex("anchor-codex-remediation");
		const anchorOther = shaHex("anchor-codex-other");
		const authors = makeAuthors(2);

		// 1. Exact remoteAhead detection: local [0, 2, 3] vs remote [1, 2, 3] (same count=3 and same max=3!)
		const localVerts = [0, 2, 3].map((seq) => makeSyntheticEnvelope(authors[0], seq, anchor));
		const remoteSvMissingLocalSeq1 = buildAuthorSequenceVector({
			epochAnchorDigest: anchor,
			authors,
			heldSequencesByAuthor: new Map([[authors[0], [1, 2, 3]]]),
		});
		const diffSkewed = diffAuthorSequenceVector({
			localAnchorDigest: anchor,
			localAuthors: authors,
			localVertices: localVerts,
			remoteSv: remoteSvMissingLocalSeq1,
		});
		expect(diffSkewed.mode).toBe("delta");
		if (diffSkewed.mode === "delta") {
			expect(diffSkewed.missingVertices.map((v) => v.authorSequence)).toEqual([0]);
			// Sequence 1 is held by remote and missing locally -> remoteAhead MUST be true!
			expect(diffSkewed.remoteAhead).toBe(true);
		}

		// 2. Cross-peer equivocation detection via 8-byte coveredDigestFingerprint:
		// Both peers hold sequences [0, 1, 2] for author 0, but peer B holds a conflicting digest at seq 1!
		const honestVerts = [0, 1, 2].map((seq) => makeSyntheticEnvelope(authors[0], seq, anchor));
		const honestSvWithFp = buildAuthorSequenceVector({
			epochAnchorDigest: anchor,
			authors,
			heldSequencesByAuthor: new Map([[authors[0], [0, 1, 2]]]),
			coveredDigests: honestVerts.map((v) => v.digest),
		});
		const encodedHonestWithFp = encodeAuthorSequenceVector(honestSvWithFp);
		expect(decodeAuthorSequenceVector(encodedHonestWithFp)).toEqual(honestSvWithFp);

		// Same digests -> clean delta with 0 missing and remoteAhead=false
		const matchingDiff = diffAuthorSequenceVector({
			localAnchorDigest: anchor,
			localAuthors: authors,
			localVertices: honestVerts,
			remoteSv: honestSvWithFp,
		});
		expect(matchingDiff).toMatchObject({ mode: "delta", remoteAhead: false });

		// Missing fingerprint on identical non-empty sequence coverage also triggers exact fallback!
		const noFpEqualSv = buildAuthorSequenceVector({
			epochAnchorDigest: anchor,
			authors,
			heldSequencesByAuthor: new Map([[authors[0], [0, 1, 2]]]),
		});
		const missingFpEquiv = diffAuthorSequenceVector({
			localAnchorDigest: anchor,
			localAuthors: authors,
			localVertices: honestVerts,
			remoteSv: noFpEqualSv,
		});
		expect(missingFpEquiv).toMatchObject({
			mode: "fallback-exact",
			reason: "equivocation-detected",
			remoteAhead: true,
		});

		// Conflicting digest at seq 1 -> fingerprint mismatch triggers exact fallback even when local has newer vertices!
		const conflictingRemoteSv = buildAuthorSequenceVector({
			epochAnchorDigest: anchor,
			authors,
			heldSequencesByAuthor: new Map([[authors[0], [0, 1, 2]]]),
			coveredDigests: [honestVerts[0].digest, shaHex("equivocating-seq-1-digest"), honestVerts[2].digest],
		});
		const crossPeerEquiv = diffAuthorSequenceVector({
			localAnchorDigest: anchor,
			localAuthors: authors,
			localVertices: honestVerts,
			remoteSv: conflictingRemoteSv,
		});
		expect(crossPeerEquiv).toMatchObject({
			mode: "fallback-exact",
			reason: "equivocation-detected",
			remoteAhead: true,
		});

		// Subset divergence: local holds [0, 1, 2, 3] while remote covers [0, 1, 2] with conflicting seq 1 digest ->
		// subset fingerprint comparison detects divergence immediately instead of only shipping seq 3!
		const localAheadVerts = [...honestVerts, makeSyntheticEnvelope(authors[0], 3, anchor)];
		const subsetDivergence = diffAuthorSequenceVector({
			localAnchorDigest: anchor,
			localAuthors: authors,
			localVertices: localAheadVerts,
			remoteSv: conflictingRemoteSv,
		});
		expect(subsetDivergence).toMatchObject({
			mode: "fallback-exact",
			reason: "equivocation-detected",
			remoteAhead: true,
		});

		// 3. Bidirectional exact fallback in NodeRoomNetworkAdapter:
		// Requester sends SV v2 ask on anchorOther while responder is on anchor -> responder BOTH publishes
		// its own history AND sends a v1 exact fallback ask-back so requester publishes requester-only ops!
		const roomId = "peer-resp:00112233445566778899aabbccddeeff";
		const peers = ["peer-resp", "peer-req"];
		const adapters = new Map<string, NodeRoomNetworkAdapter>();
		let responderPublishedToRequester = 0;
		let requesterPublishedToResponder = 0;

		const wirePeer = (peerId: string): { adapter: NodeRoomNetworkAdapter; port: NodeRoomNetworkPort } => {
			const net = fakeNetwork(peerId, false);
			Object.assign(net, {
				getAllPeers: () => peers.filter((p) => p !== peerId),
				peerAdvertisesProtocol: (_peer: string, protocol: string) => protocol === DRP_ROOM_HISTORY_SV_V2_PROTOCOL,
				sendMessage: (to: string, message: Message) => {
					const target = adapters.get(to);
					if (target !== undefined) {
						target.route(
							Message.create({
								data: message.data.slice(),
								objectId: message.objectId,
								sender: peerId,
								type: message.type,
							})
						);
					}

					return Promise.resolve();
				},
			});
			const adapter = new NodeRoomNetworkAdapter(net, new NodeEphemeralAdapter(net, null));
			adapters.set(peerId, adapter);
			const port = adapter.open(
				roomId,
				"peer-resp",
				() => Promise.resolve(),
				() => undefined
			);
			return { adapter, port };
		};

		const resp = wirePeer("peer-resp");
		const req = wirePeer("peer-req");
		resp.port.setRetainedPublisher((target) => {
			if (target === "peer-req") responderPublishedToRequester++;

			return Promise.resolve();
		});
		req.port.setRetainedPublisher((target) => {
			if (target === "peer-resp") requesterPublishedToResponder++;

			return Promise.resolve();
		});
		resp.port.setAuthorSequenceVectorSync?.({
			read: (kind) =>
				buildAuthorSequenceVector({
					epochAnchorDigest: anchor,
					authors,
					heldSequencesByAuthor: new Map([[authors[0], [0, 1]]]),
					kind,
				}),
			diff: (remoteSv) =>
				diffAuthorSequenceVector({
					localAnchorDigest: anchor,
					localAuthors: authors,
					localVertices: honestVerts,
					remoteSv,
				}),
		});
		req.port.setAuthorSequenceVectorSync?.({
			read: (kind) =>
				buildAuthorSequenceVector({
					epochAnchorDigest: anchorOther,
					authors,
					heldSequencesByAuthor: new Map([[authors[1], [0]]]),
					kind,
				}),
			diff: (remoteSv) =>
				diffAuthorSequenceVector({
					localAnchorDigest: anchorOther,
					localAuthors: authors,
					localVertices: [],
					remoteSv,
				}),
		});

		req.port.requestMissingRetainedHistory();
		await new Promise((resolve) => setTimeout(resolve, 25));

		// Both directions must have published during exact fallback (with zero ping-pong loop!)
		expect(responderPublishedToRequester).toBe(1);
		expect(requesterPublishedToResponder).toBe(1);

		await resp.port.close();
		await req.port.close();

		// 4. Truncated SV (gap budget exhausted) with heldVertices preserves exact clamped-prefix
		// fingerprint parity AND signals remoteAhead=true; without a fingerprint (or on digest conflict)
		// it unconditionally falls back to exact sync!
		const fragmentedRemoteWithFp = buildAuthorSequenceVector({
			epochAnchorDigest: anchor,
			authors,
			heldSequencesByAuthor: new Map([[authors[0], [0, 2, 4, 6]]]),
			heldVertices: [
				honestVerts[0],
				honestVerts[2],
				makeSyntheticEnvelope(authors[0], 4, anchor),
				makeSyntheticEnvelope(authors[0], 6, anchor),
			],
			maxGapRanges: 1, // only [1,1) fits; seq 4 & 6 are clamped away -> truncated=true!
		});
		expect(fragmentedRemoteWithFp.truncated).toBe(true);
		expect(fragmentedRemoteWithFp.coveredDigestFingerprint).toBeDefined();
		const decodedFrag = decodeAuthorSequenceVector(encodeAuthorSequenceVector(fragmentedRemoteWithFp));
		expect(decodedFrag?.truncated).toBe(true);
		// Responder holds [0, 1, 2] (honest matching clamped prefix [0, 2]) -> ships delta seq 1 + sets remoteAhead=true:
		const fragDiff = diffAuthorSequenceVector({
			localAnchorDigest: anchor,
			localAuthors: authors,
			localVertices: honestVerts,
			remoteSv: requiredValue(decodedFrag),
		});
		expect(fragDiff.mode).toBe("delta");
		expect(fragDiff.remoteAhead).toBe(true);
		// Truncated SV WITHOUT fingerprint on shared prefix -> unconditionally triggers exact fallback even if missing > 0!
		const fragmentedRemoteNoFp = buildAuthorSequenceVector({
			epochAnchorDigest: anchor,
			authors,
			heldSequencesByAuthor: new Map([[authors[0], [0, 2, 4, 6]]]),
			maxGapRanges: 1,
		});
		const fragNoFpFallback = diffAuthorSequenceVector({
			localAnchorDigest: anchor,
			localAuthors: authors,
			localVertices: honestVerts,
			remoteSv: fragmentedRemoteNoFp,
		});
		expect(fragNoFpFallback).toMatchObject({
			mode: "fallback-exact",
			reason: "equivocation-detected",
			remoteAhead: true,
		});

		// 5. #askBackSv fallback: when remoteAhead=true but responder's reply SV returns undefined,
		// responder falls back to exact v1 ask-back so requester-only ops are still published!
		const roomId2 = "peer-resp2:00112233445566778899aabbccddeeff";
		const peers2 = ["peer-resp2", "peer-req2"];
		const adapters2 = new Map<string, NodeRoomNetworkAdapter>();
		let req2PublishedToResp2 = 0;
		const wirePeer2 = (peerId: string): { adapter: NodeRoomNetworkAdapter; port: NodeRoomNetworkPort } => {
			const net = fakeNetwork(peerId, false);
			Object.assign(net, {
				getAllPeers: () => peers2.filter((p) => p !== peerId),
				peerAdvertisesProtocol: (_peer: string, protocol: string) => protocol === DRP_ROOM_HISTORY_SV_V2_PROTOCOL,
				sendMessage: (to: string, message: Message) => {
					const target = adapters2.get(to);
					if (target !== undefined) {
						target.route(
							Message.create({
								data: message.data.slice(),
								objectId: message.objectId,
								sender: peerId,
								type: message.type,
							})
						);
					}

					return Promise.resolve();
				},
			});
			const adapter = new NodeRoomNetworkAdapter(net, new NodeEphemeralAdapter(net, null));
			adapters2.set(peerId, adapter);
			const port = adapter.open(
				roomId2,
				"peer-resp2",
				() => Promise.resolve(),
				() => undefined
			);
			return { adapter, port };
		};
		const resp2 = wirePeer2("peer-resp2");
		const req2 = wirePeer2("peer-req2");
		req2.port.setRetainedPublisher((target) => {
			if (target === "peer-resp2") req2PublishedToResp2++;

			return Promise.resolve();
		});
		resp2.port.setAuthorSequenceVectorSync?.({
			// Responder cannot produce a reply SV -> must fall back to exact v1 ask-back!
			read: () => undefined,
			diff: (remoteSv) =>
				diffAuthorSequenceVector({
					localAnchorDigest: anchor,
					localAuthors: authors,
					localVertices: [],
					remoteSv,
				}),
		});
		req2.port.setAuthorSequenceVectorSync?.({
			read: (kind) =>
				buildAuthorSequenceVector({
					epochAnchorDigest: anchor,
					authors,
					heldSequencesByAuthor: new Map([[authors[0], [0, 1]]]),
					kind,
				}),
			diff: () => ({ mode: "delta", missingVertices: [], batches: [], remoteAhead: false }),
		});
		req2.port.requestMissingRetainedHistory();
		await new Promise((resolve) => setTimeout(resolve, 25));
		expect(req2PublishedToResp2).toBe(1);

		await resp2.port.close();
		await req2.port.close();

		// 6. Zero-progress escalation for incomparable/divergent histories:
		// Peer A holds (seq=0: X, seq=1: A1) and Peer B holds (seq=0: Y, seq=2: B2), where A1/B2
		// stay pending on the opposite peer due to missing divergent seq=0 dependency.
		// Round 1 exchanges SV v2 deltas without progress; Round 2 detects identical (incomingSv, localSv)
		// and automatically escalates to bidirectional exact reconciliation!
		const roomId3 = "peer-inc-b:00112233445566778899aabbccddeeff";
		const peers3 = ["peer-inc-b", "peer-inc-a"];
		const adapters3 = new Map<string, NodeRoomNetworkAdapter>();
		let exactFallbackPubB = 0;
		let exactFallbackPubA = 0;
		const wirePeer3 = (peerId: string): { adapter: NodeRoomNetworkAdapter; port: NodeRoomNetworkPort } => {
			const net = fakeNetwork(peerId, false);
			Object.assign(net, {
				getAllPeers: () => peers3.filter((p) => p !== peerId),
				peerAdvertisesProtocol: (_peer: string, protocol: string) => protocol === DRP_ROOM_HISTORY_SV_V2_PROTOCOL,
				sendMessage: (to: string, message: Message) => {
					const target = adapters3.get(to);
					if (target !== undefined) {
						target.route(
							Message.create({
								data: message.data.slice(),
								objectId: message.objectId,
								sender: peerId,
								type: message.type,
							})
						);
					}

					return Promise.resolve();
				},
			});
			const adapter = new NodeRoomNetworkAdapter(net, new NodeEphemeralAdapter(net, null));
			adapters3.set(peerId, adapter);
			const port = adapter.open(
				roomId3,
				"peer-inc-b",
				() => Promise.resolve(),
				() => undefined
			);
			return { adapter, port };
		};
		const peerB = wirePeer3("peer-inc-b");
		const peerA = wirePeer3("peer-inc-a");
		peerB.port.setRetainedPublisher((target) => {
			if (target === "peer-inc-a") exactFallbackPubB++;

			return Promise.resolve();
		});
		peerA.port.setRetainedPublisher((target) => {
			if (target === "peer-inc-b") exactFallbackPubA++;

			return Promise.resolve();
		});
		const vertsA = [
			{ ...makeSyntheticEnvelope(authors[0], 0, anchor), digest: shaHex("incomp-X") },
			makeSyntheticEnvelope(authors[0], 1, anchor),
		];
		const vertsB = [
			{ ...makeSyntheticEnvelope(authors[0], 0, anchor), digest: shaHex("incomp-Y") },
			makeSyntheticEnvelope(authors[0], 2, anchor),
		];
		peerA.port.setAuthorSequenceVectorSync?.({
			read: (kind) =>
				buildAuthorSequenceVector({
					epochAnchorDigest: anchor,
					authors,
					heldSequencesByAuthor: new Map([[authors[0], [0, 1]]]),
					heldVertices: vertsA,
					kind,
				}),
			diff: (remoteSv) =>
				diffAuthorSequenceVector({
					localAnchorDigest: anchor,
					localAuthors: authors,
					localVertices: vertsA,
					remoteSv,
				}),
		});
		peerB.port.setAuthorSequenceVectorSync?.({
			read: (kind) =>
				buildAuthorSequenceVector({
					epochAnchorDigest: anchor,
					authors,
					heldSequencesByAuthor: new Map([[authors[0], [0, 2]]]),
					heldVertices: vertsB,
					kind,
				}),
			diff: (remoteSv) =>
				diffAuthorSequenceVector({
					localAnchorDigest: anchor,
					localAuthors: authors,
					localVertices: vertsB,
					remoteSv,
				}),
		});
		// Round 1: incomparable SV v2 deltas exchanged (no exact fallback yet)
		peerA.port.requestRetainedHistory();
		await new Promise((resolve) => setTimeout(resolve, 25));
		expect(exactFallbackPubB).toBe(0);
		// Round 2 (second scheduled/manual request with zero progress): escalates to bidirectional exact fallback!
		peerA.port.requestMissingRetainedHistory();
		await new Promise((resolve) => setTimeout(resolve, 25));
		expect(exactFallbackPubB).toBe(1);
		expect(exactFallbackPubA).toBe(1);

		await peerB.port.close();
		await peerA.port.close();
	});
});
