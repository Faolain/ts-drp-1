import { CanonicalDecodingError, compareBytes, decodeCanonical, encodeCanonical, hashDomain } from "@ts-drp/canonical";
import { openCanonicalDecodeScope } from "@ts-drp/canonical/decode-scope";
import { observeCanonicalCalls } from "@ts-drp/canonical/instrumentation";
import {
	digestReceivedVertexPreimage,
	vertexCanonicalBytes,
} from "@ts-drp/protocol-v3/internal/received-vertex-authentication";
import { generateKeyPairSync, sign, verify, webcrypto } from "node:crypto";
import type { KeyPairKeyObjectResult } from "node:crypto";
import { deflateRawSync as nodeDeflateRawSync } from "node:zlib";
import { describe, expect, it } from "vitest";

import {
	archiveAppendMatchesCut,
	captureCreatorArchiveAppendBinding,
} from "../../protocol-v3/src/internal/creator-archive-append.js";
import { checkColumnarObject } from "../src/archive-columnar.js";
import { verifyArchiveSegmentDigestIntegrity } from "../src/archive.js";
import { buildMerkleTree, inclusionProof } from "../src/ct-merkle.js";
import { type CloseSetHistoryCommitmentInput, deriveCloseSetHistoryCommitment } from "../src/history-commitment.js";
import {
	appendArchiveIndex,
	ARCHIVE_COLUMNAR_MAGIC,
	ArchiveKeyRing,
	type ArchiveLimits,
	type ArchiveRecord,
	type ArchiveSegment,
	buildArchiveChunkAad,
	buildArchiveSegmentV2,
	type ClosedArchiveSourceRecord,
	commitEncryptedArchiveSegments,
	commitEncryptedArchiveSegmentsV2,
	CompactMerkleAccumulator,
	compressDeflateRaw,
	createVerifiedArchiveContentPager,
	createVerifiedArchivePager,
	decodeColumnarArchiveContentChunk,
	decodeColumnarArchiveSegmentChunks,
	decompressDeflateRawBounded,
	decryptArchiveSegment,
	decryptArchiveSegmentV2,
	deflateRawPure,
	deriveClosedEpochArchiveAppend,
	EMPTY_MERKLE_ROOT,
	encodeColumnarArchiveSegmentChunks,
	encryptArchiveSegment,
	encryptArchiveSegmentV2,
	eraseSegmentKey,
	fetchVerifiedArchiveContentPage,
	fetchVerifiedArchivePage,
	generateSegmentDek,
	inflateRawBoundedPure,
	inspectArchiveSegmentChunkPlan,
	produceClosedEpochArchive,
	readArchiveSegment,
	readArchiveSegmentContentOnly,
	type UntrustedArchivePageFetchResult,
	type UntrustedArchivePageSource,
	verifyArchiveIndexEntry,
	verifyEncryptedArchiveSegmentV2Blind,
} from "../src/index.js";
import type { AccumulatorSnapshot, EpochVertex } from "../src/types.js";
import { digestReconstructedVertexWasm } from "../src/wasm-accelerator/index.js";

function requireFixture<T>(value: T | undefined | null): T {
	if (value == null) throw new Error("Missing test fixture");
	return value;
}

const hex = (bytes: Uint8Array): string => Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
const EMPTY_ROOT_HEX = hex(EMPTY_MERKLE_ROOT);

// Deterministic xorshift32 PRNG for reproducible fuzzing.
function makeRng(seed: number): {
	nextU32(): number;
	nextInt(maxExclusive: number): number;
	nextBytes(len: number): Uint8Array;
} {
	let state = seed >>> 0 || 1;
	const nextU32 = (): number => {
		state ^= state << 13;
		state ^= state >>> 17;
		state ^= state << 5;
		return state >>> 0;
	};
	const nextInt = (maxExclusive: number): number => nextU32() % maxExclusive;
	const nextBytes = (len: number): Uint8Array => {
		const out = new Uint8Array(len);
		for (let i = 0; i < len; i++) out[i] = nextU32() & 0xff;
		return out;
	};
	return { nextU32, nextInt, nextBytes };
}

function makeEpochFixture(input: {
	objectId: string;
	epoch: number;
	count: number;
	previousHistorySnapshot?: AccumulatorSnapshot;
	archiveRoot?: string;
	authorIds?: readonly string[];
}): {
	anchor: string;
	anchorBytes: Uint8Array;
	close: CloseSetHistoryCommitmentInput;
	sources: ClosedArchiveSourceRecord[];
	keys: KeyPairKeyObjectResult[];
	authors: readonly string[];
} {
	const previousHistorySnapshot = input.previousHistorySnapshot ?? new CompactMerkleAccumulator().snapshot();
	const prevAcc = CompactMerkleAccumulator.fromSnapshot(previousHistorySnapshot);
	const anchorBytes = encodeCanonical({
		kind: "drp-epoch-anchor",
		protocolMajor: 3,
		objectId: input.objectId,
		epoch: input.epoch,
		aclDigest: "11".repeat(32),
		archiveIndexRoot: input.archiveRoot ?? EMPTY_ROOT_HEX,
		blueprintDigest: "22".repeat(32),
		cryptoSuiteId: "ed25519-sha256-v3",
		cutDigest: "33".repeat(32),
		historyRoot: hex(prevAcc.root()),
		historySize: prevAcc.size,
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
				objectId: input.objectId,
				epoch: input.epoch,
				hash: anchor,
				dependencies: [],
			},
		],
	]);
	const authors = input.authorIds ?? ["aa".repeat(32), "bb".repeat(32)];
	const keys = authors.map(() => generateKeyPairSync("ed25519"));
	const authorSeqs = new Array<number>(authors.length).fill(0);
	const sources: ClosedArchiveSourceRecord[] = [];
	// Maintain a strict antichain DAG: every 3 messages create two concurrent siblings off `joinTip`
	// and then a 2-parent merge vertex, producing genuine multi-parent antichain DAGs for any count.
	let joinTip = anchor;
	let branchA: string | null = null;
	let branchB: string | null = null;

	for (let i = 0; i < input.count; i++) {
		const aIdx = i % authors.length;
		const author = authors[aIdx];
		const authorSequence = authorSeqs[aIdx]++;
		const phase = i % 3;
		let deps: string[];
		if (phase === 0 || phase === 1) {
			deps = [joinTip];
		} else {
			deps = [requireFixture(branchA), requireFixture(branchB)].sort();
		}
		const operation = {
			action: "message",
			clientOperationId: `e${input.epoch}-m${i}`,
			displayTimeMs: 1_791_662_400_000 + input.epoch * 1000 + i,
			text: `epoch ${input.epoch} message #${i} by author ${aIdx}`,
		};
		const exactCanonicalPreimageBytes = vertexCanonicalBytes({
			kind: "drp-vertex",
			protocolMajor: 3,
			objectId: input.objectId,
			epoch: input.epoch,
			anchor,
			author,
			authorSequence,
			logicalTime: i + 1,
			dependencies: deps,
			operation,
		});
		const preimageDigest = digestReceivedVertexPreimage(exactCanonicalPreimageBytes);
		const vertexDigest = hex(preimageDigest);
		const detachedSignature = new Uint8Array(sign(null, preimageDigest, keys[aIdx].privateKey));
		vertices.set(vertexDigest, {
			kind: "drp-vertex",
			objectId: input.objectId,
			epoch: input.epoch,
			anchor,
			dependencies: deps,
			hash: vertexDigest,
			operation,
		});
		sources.push({ vertexDigest, exactCanonicalPreimageBytes, detachedSignature });
		if (phase === 0) {
			branchA = vertexDigest;
			branchB = null;
		} else if (phase === 1) {
			branchB = vertexDigest;
		} else {
			joinTip = vertexDigest;
			branchA = null;
			branchB = null;
		}
	}

	const frontier =
		branchA !== null && branchB !== null ? [branchA, branchB].sort() : branchA !== null ? [branchA] : [joinTip];
	const close: CloseSetHistoryCommitmentInput = {
		exactCanonicalEpochAnchorPreimageBytes: anchorBytes,
		vertices,
		frontier,
		authenticatedCanonicalPreimageByteLengths: new Map(
			sources.map((s) => [s.vertexDigest, s.exactCanonicalPreimageBytes.byteLength])
		),
		maxEpochBytes: 1_048_576,
		maxEpochVertices: input.count + 4,
		previousHistorySnapshot,
	};
	return { anchor, anchorBytes, close, sources, keys, authors };
}

describe("Columnar content reconstruction", () => {
	it("hashes reconstructed vertices across SHA-256 padding boundaries and caps WASM scratch", () => {
		const bytes = makeRng(0x57564535).nextBytes(8193);
		for (const length of [1, 23, 24, 31, 32, 33, 87, 88, 95, 96, 97, 8191, 8192]) {
			const input = bytes.subarray(1, 1 + length);
			expect(digestReconstructedVertexWasm(input)).toBe(hex(hashDomain("ts-drp/vertex/v3", input)));
		}
		expect(digestReconstructedVertexWasm(bytes)).toBeNull();
		expect(digestReconstructedVertexWasm(new Uint8Array())).toBeNull();
	});

	it("peeks fixed codes without consuming the next stored block or accepting reserved symbols", () => {
		// Empty non-final fixed block (10 bits) immediately followed by a final stored block.
		const stream = Uint8Array.of(0x02, 0x04, 1, 0, 0xfe, 0xff, 65);
		expect(inflateRawBoundedPure(stream, 1)).toEqual(Uint8Array.of(65));
		expect(() => inflateRawBoundedPure(Uint8Array.of(...stream, 0), 1)).toThrow(/trailing data/);
		// Reserved fixed literal/length 286, then length 3 with reserved distances 30 and 31.
		expect(() => inflateRawBoundedPure(Uint8Array.of(0x1b, 3, 0), 1)).toThrow(/invalid RFC 1951 length symbol/);
		for (const second of [0x3e, 0x7e]) {
			expect(() => inflateRawBoundedPure(Uint8Array.of(3, second, 0), 1)).toThrow(/invalid RFC 1951 distance symbol/);
		}
	});

	it("preserves exact object bytes and rejects malformed slices and overflowing deltas", () => {
		const frame = { objectId: "room:scan", epoch: 1, startOrdinal: 0, recordCount: 2, maxDecompressedBytes: 65536 };
		const anchor = "ab".repeat(32);
		const operation = { a: "abc" };
		const settlementSource = { b: "def" };
		const max = Number.MAX_SAFE_INTEGER;
		const records = [0, 1].map((ordinal) => {
			const exactCanonicalPreimageBytes = encodeCanonical({
				kind: "drp-vertex",
				protocolMajor: 3,
				objectId: frame.objectId,
				epoch: frame.epoch,
				anchor,
				author: "alice",
				authorSequence: max - 1 + ordinal,
				logicalTime: max - 2 + ordinal * 2,
				dependencies: [anchor],
				operation,
				settlementSource,
			});
			return {
				ordinal,
				exactCanonicalPreimageBytes,
				detachedSignature: new Uint8Array(64),
				vertexDigest: hex(hashDomain("ts-drp/vertex/v3", exactCanonicalPreimageBytes)),
			};
		});
		const { contentChunk } = encodeColumnarArchiveSegmentChunks({ ...frame, records, forcePureFallback: true });
		const read = (chunk: Uint8Array): ReturnType<typeof decodeColumnarArchiveContentChunk> =>
			decodeColumnarArchiveContentChunk({ ...frame, contentChunk: chunk });
		const close = openCanonicalDecodeScope();
		let decodes = 0;
		observeCanonicalCalls((kind) => {
			if (kind === "decode") decodes++;
		});
		try {
			expect(read(contentChunk).records).toEqual(
				records.map(({ ordinal, vertexDigest, exactCanonicalPreimageBytes }) => ({
					ordinal,
					vertexDigest,
					exactCanonicalPreimageBytes,
				}))
			);
			expect(decodes).toBe(0);
		} finally {
			observeCanonicalCalls(undefined);
			close();
		}

		let offset = ARCHIVE_COLUMNAR_MAGIC.length + 1;
		while (contentChunk[offset++] >= 128) {
			/* skip declared length */
		}
		const body = Buffer.from(inflateRawBoundedPure(contentChunk.subarray(offset), frame.maxDecompressedBytes));
		const replace = (from: Uint8Array, to: Uint8Array): Uint8Array => {
			const at = body.indexOf(from);
			expect(at).toBeGreaterThanOrEqual(0);
			expect(to.length).toBe(from.length);
			const changed = Uint8Array.from(body);
			changed.set(to, at);
			return Uint8Array.of(...contentChunk.subarray(0, offset), ...deflateRawPure(changed));
		};
		for (const [field, value] of Object.entries({ operation, settlementSource })) {
			const encoded = encodeCanonical(value);
			const badRoot = encoded.slice();
			badRoot[0] = 9; // MAP is well formed but not an object.
			const bom = encoded.slice();
			bom.set([0xef, 0xbb, 0xbf], bom.length - 3);
			for (const invalid of [badRoot, bom]) {
				const changed = replace(encoded, invalid);
				expect(() => read(changed)).toThrow(`columnar vertex ${field} is not a canonical plain object`);
			}
			const malformed = encoded.slice();
			malformed[malformed.length - 1] = 0xff;
			const changed = replace(encoded, malformed);
			expect(() => read(changed)).toThrow("invalid UTF-8 string");
		}
		for (const [field, delta] of Object.entries({ authorSequence: max - 1, logicalTime: max - 2 })) {
			// Increase just the first signed delta, causing the second sum to reach 2^53.
			const changed = replace(encodeCanonical(delta).subarray(1), encodeCanonical(delta + 1).subarray(1));
			expect(() => read(changed)).toThrow(`columnar ${field} out of valid safe integer range`);
		}
	});

	it("enforces tightened canonical limits in checkColumnarObject and rejects multi-member deflate streams", () => {
		const nested = encodeCanonical({ a: { b: { c: [1, 2, 3] } } });
		// Default limits keep the zero-copy scanner fast path with zero full decodes.
		const close = openCanonicalDecodeScope();
		let decodes = 0;
		observeCanonicalCalls((kind) => {
			if (kind === "decode") decodes++;
		});
		try {
			checkColumnarObject(nested, { maxBytes: nested.byteLength, maxDepth: 128, maxItems: 1_000_000 }, "operation");
			expect(decodes).toBe(0);
		} finally {
			observeCanonicalCalls(undefined);
			close();
		}

		// Tightened maxDepth, maxItems, or maxBytes MUST NOT be bypassed by the zero-copy fast path.
		for (const [limits, expectedLimit] of [
			[{ maxBytes: nested.byteLength, maxDepth: 2, maxItems: 1_000_000 }, "depth"],
			[{ maxBytes: nested.byteLength, maxDepth: 128, maxItems: 3 }, "items"],
			[{ maxBytes: nested.byteLength - 1, maxDepth: 128, maxItems: 1_000_000 }, "bytes"],
		] as const) {
			let caught: unknown;
			try {
				checkColumnarObject(nested, limits, "operation");
			} catch (error) {
				caught = error;
			}
			expect(caught).toBeInstanceOf(CanonicalDecodingError);
			expect((caught as CanonicalDecodingError).resourceLimit).toBe(expectedLimit);
		}

		// Multi-member RFC 1951 deflate-raw streams (two concatenated valid streams) MUST fail closed.
		const partA = new TextEncoder().encode("first-member-payload");
		const partB = new TextEncoder().encode("second-member-payload");
		const multiPure = Uint8Array.of(...deflateRawPure(partA), ...deflateRawPure(partB));
		const multiZlib = Uint8Array.of(
			...new Uint8Array(nodeDeflateRawSync(partA, { level: 6 })),
			...new Uint8Array(nodeDeflateRawSync(partB, { level: 6 }))
		);
		for (const stream of [multiPure, multiZlib]) {
			expect(() => decompressDeflateRawBounded(stream, 1024)).toThrow(/trailing data/);
			expect(() => inflateRawBoundedPure(stream, 1024)).toThrow(/trailing data/);
		}

		// Appending a second valid deflate-raw member onto a real columnar contentChunk MUST be rejected.
		const frame = {
			objectId: "room:multi-member",
			epoch: 0,
			startOrdinal: 0,
			recordCount: 1,
			maxDecompressedBytes: 65536,
		};
		const anchor = "cd".repeat(32);
		const preimage = encodeCanonical({
			kind: "drp-vertex",
			protocolMajor: 3,
			objectId: frame.objectId,
			epoch: frame.epoch,
			anchor,
			author: "alice",
			authorSequence: 0,
			logicalTime: 1,
			dependencies: [anchor],
			operation: { action: "ping" },
		});
		const { contentChunk } = encodeColumnarArchiveSegmentChunks({
			...frame,
			records: [
				{
					ordinal: 0,
					exactCanonicalPreimageBytes: preimage,
					detachedSignature: new Uint8Array(64),
					vertexDigest: hex(hashDomain("ts-drp/vertex/v3", preimage)),
				},
			],
			forcePureFallback: true,
		});
		const appendedMember = Uint8Array.of(...contentChunk, ...deflateRawPure(Uint8Array.of(1, 2, 3)));
		expect(() => decodeColumnarArchiveContentChunk({ ...frame, contentChunk: appendedMember })).toThrow(
			/trailing data/
		);
	});
});

describe("Wave 2 Rank 7: Columnar Archive Segment v2 (drp-columnar-v1), Split Chunks & Compress-Before-7c-AEAD", () => {
	it("proves differential RFC 1951 deflate-raw parity between native node:zlib and pure-TS fallback + zip-bomb defense", () => {
		const rng = makeRng(0x5eed1234);
		const samples: Uint8Array[] = [
			new Uint8Array(0),
			Uint8Array.of(0),
			Uint8Array.of(1, 2, 3, 4, 5),
			new TextEncoder().encode("hello columnar archive! ".repeat(500)),
			rng.nextBytes(128),
			rng.nextBytes(4096),
			// Multi-block > 65535 bytes incompressible + compressible mix
			((): Uint8Array<ArrayBuffer> => {
				const buf = new Uint8Array(80_000);
				buf.set(rng.nextBytes(40_000), 0);
				buf.fill(0x41, 40_000, 80_000);
				return buf;
			})(),
		];

		for (const sample of samples) {
			const deterministicDeflated = compressDeflateRaw(sample);
			const pureDeflated = deflateRawPure(sample);
			const nodeZlibDeflated = new Uint8Array(nodeDeflateRawSync(sample, { level: 6 }));

			// Cross-runtime determinism: compressDeflateRaw MUST equal deflateRawPure bit-for-bit!
			expect(compareBytes(deterministicDeflated, pureDeflated)).toBe(0);

			// Cross-engine parity: pure-TS inflates native dynamic Huffman & native inflates deterministic fixed/stored blocks.
			expect(inflateRawBoundedPure(nodeZlibDeflated, sample.byteLength)).toEqual(sample);
			expect(decompressDeflateRawBounded(deterministicDeflated, sample.byteLength)).toEqual(sample);
			expect(decompressDeflateRawBounded(nodeZlibDeflated, sample.byteLength)).toEqual(sample);
			expect(inflateRawBoundedPure(deterministicDeflated, sample.byteLength)).toEqual(sample);

			// Exact cap-1 must fail on non-empty payloads!
			if (sample.byteLength > 0) {
				expect(() => decompressDeflateRawBounded(deterministicDeflated, sample.byteLength - 1)).toThrow();
				expect(() => inflateRawBoundedPure(nodeZlibDeflated, sample.byteLength - 1)).toThrow();
			}

			// Trailing garbage byte MUST be refused by both engines!
			const withTrailing = new Uint8Array(deterministicDeflated.byteLength + 1);
			withTrailing.set(deterministicDeflated, 0);
			withTrailing[deterministicDeflated.byteLength] = 0xab;
			expect(() => decompressDeflateRawBounded(withTrailing, sample.byteLength + 16)).toThrow();
			expect(() => inflateRawBoundedPure(withTrailing, sample.byteLength + 16)).toThrow();

			// Truncated stream MUST fail closed!
			if (deterministicDeflated.byteLength > 1) {
				const truncated = deterministicDeflated.subarray(0, deterministicDeflated.byteLength - 1);
				expect(() => decompressDeflateRawBounded(truncated, sample.byteLength + 16)).toThrow();
				expect(() => inflateRawBoundedPure(truncated, sample.byteLength + 16)).toThrow();
			}
		}

		// Zip-bomb test: 4 MiB of zeros compresses >100× (both dynamic Huffman & deterministic fixed Huffman);
		// both engines reject under 4 KiB cap without OOM!
		const bombRaw = new Uint8Array(4 * 1024 * 1024);
		const bombCompressed = new Uint8Array(nodeDeflateRawSync(bombRaw, { level: 6 }));
		const bombPureCompressed = compressDeflateRaw(bombRaw);
		expect(bombCompressed.byteLength).toBeLessThan(8192);
		expect(bombPureCompressed.byteLength).toBeLessThan(65536);
		expect(() => decompressDeflateRawBounded(bombCompressed, 4096)).toThrow();
		expect(() => inflateRawBoundedPure(bombCompressed, 4096)).toThrow();
		expect(() => decompressDeflateRawBounded(bombPureCompressed, 4096)).toThrow();
		expect(() => inflateRawBoundedPure(bombPureCompressed, 4096)).toThrow();

		// Crafted drp-columnar-v1 zip-bomb (both honest over-cap header and lying small header!)
		const makeFramedBomb = (claimedLen: number): Uint8Array => {
			const header = new Uint8Array(ARCHIVE_COLUMNAR_MAGIC.byteLength + 1 + 4);
			header.set(ARCHIVE_COLUMNAR_MAGIC, 0);
			header[ARCHIVE_COLUMNAR_MAGIC.byteLength] = 0x01; // deflate-raw
			// Write varuint for claimedLen
			let v = claimedLen;
			let p = ARCHIVE_COLUMNAR_MAGIC.byteLength + 1;
			while (v >= 0x80) {
				header[p++] = v % 0x80 | 0x80;
				v = Math.floor(v / 0x80);
			}
			header[p++] = v;
			const framed = new Uint8Array(p + bombCompressed.byteLength);
			framed.set(header.subarray(0, p), 0);
			framed.set(bombCompressed, p);
			return framed;
		};
		expect(() =>
			decodeColumnarArchiveContentChunk({
				contentChunk: makeFramedBomb(bombRaw.byteLength),
				objectId: "room:bomb",
				epoch: 0,
				startOrdinal: 0,
				recordCount: 1,
				maxDecompressedBytes: 4096,
			})
		).toThrow(/exceeds maxDecompressedBytes/);
		// Lying header claims 2048 bytes <= cap, but stream inflates to 4 MiB -> still caught during inflate!
		expect(() =>
			decodeColumnarArchiveContentChunk({
				contentChunk: makeFramedBomb(2048),
				objectId: "room:bomb",
				epoch: 0,
				startOrdinal: 0,
				recordCount: 1,
				maxDecompressedBytes: 4096,
			})
		).toThrow();
	});

	it("passes 1,024-case random multi-author DAG fuzz suite with 100% bit-exact canonical round-trip and Ed25519 signature verification", () => {
		const rng = makeRng(0xc010a202);
		const keyPairs = Array.from({ length: 8 }, () => generateKeyPairSync("ed25519"));
		const hexAuthors = Array.from({ length: 64 }, (_, i) => hex(hashDomain("fuzz-author/v1", Uint8Array.of(i))));
		const textAuthors = ["writer-0", "writer-alpha", "creator:node-9", "peer-unicode-🚀"];

		const TOTAL_CASES = 1024;
		for (let tc = 0; tc < TOTAL_CASES; tc++) {
			const objectId = `room:fuzz-${tc}`;
			const epoch = rng.nextInt(500);
			const startOrdinal = rng.nextInt(50_000);
			const recordCount = 1 + rng.nextInt(16);
			const numAuthors = 1 + rng.nextInt(8);
			const useMixedAuthors = tc % 5 === 0;
			const useSettlementSource = tc % 7 === 0;
			const useLargeInts = tc % 11 === 0;
			const useSmallChunks = tc % 13 === 0;

			const anchor = hex(hashDomain("fuzz-anchor/v1", encodeCanonical({ tc, epoch })));
			const extPool = [
				hex(hashDomain("fuzz-ext/v1", encodeCanonical({ tc, e: 0 }))),
				hex(hashDomain("fuzz-ext/v1", encodeCanonical({ tc, e: 1 }))),
				hex(hashDomain("fuzz-ext/v1", encodeCanonical({ tc, e: 2 }))),
			];
			const authorSeqs = new Map<string, number>();
			const records: ArchiveRecord[] = [];
			const seenDigests: string[] = [];
			let logicalTime = useLargeInts ? Number.MAX_SAFE_INTEGER - 10_000 : 1 + rng.nextInt(100);

			for (let i = 0; i < recordCount; i++) {
				const aSlot = rng.nextInt(numAuthors);
				const author =
					useMixedAuthors && aSlot % 2 === 0
						? textAuthors[aSlot % textAuthors.length]
						: hexAuthors[(tc + aSlot) % hexAuthors.length];
				const prevSeq = authorSeqs.get(author);
				const authorSequence =
					prevSeq === undefined
						? useLargeInts
							? Number.MAX_SAFE_INTEGER - 5000 + rng.nextInt(100)
							: rng.nextInt(10)
						: prevSeq + 1 + (rng.nextInt(4) === 0 ? rng.nextInt(5) : 0);
				authorSeqs.set(author, authorSequence);
				logicalTime += 1 + (rng.nextInt(5) === 0 ? rng.nextInt(20) : 0);

				// Build 1..4 unique sorted dependencies mixing anchor, intra-segment back-refs, and external deps.
				const depSet = new Set<string>();
				const wantDeps = 1 + rng.nextInt(4);
				for (let d = 0; d < wantDeps; d++) {
					const pick = rng.nextInt(4);
					if (pick === 0 || (seenDigests.length === 0 && pick < 3)) {
						depSet.add(anchor);
					} else if (pick < 3 && seenDigests.length > 0) {
						depSet.add(seenDigests[rng.nextInt(seenDigests.length)]);
					} else {
						depSet.add(extPool[rng.nextInt(extPool.length)]);
					}
				}
				const dependencies = [...depSet].sort();

				const kindVariant = (tc + i) % 3;
				const operation =
					kindVariant === 0
						? {
								action: "message",
								clientOperationId: `m-${tc}-${i}`,
								displayTimeMs: 1_791_662_400_000 + i * 17,
								text: `msg ${i} payload ${"abc".repeat(rng.nextInt(10))}`,
							}
						: kindVariant === 1
							? {
									kind: "grid-set",
									x: rng.nextInt(64),
									y: rng.nextInt(64),
									color: rng.nextInt(16),
									meta: { nested: [true, false, null, rng.nextInt(1000)] },
								}
							: {
									kind: "binary-patch",
									blob: rng.nextBytes(rng.nextInt(32)),
									flag: i % 2 === 0,
								};

				const vertexObj: Record<string, unknown> = {
					kind: "drp-vertex",
					protocolMajor: 3,
					objectId,
					epoch,
					anchor,
					author,
					authorSequence,
					logicalTime,
					dependencies,
					operation,
				};
				if (useSettlementSource && i % 2 === 0) {
					vertexObj.settlementSource = {
						epoch: Math.max(0, epoch - 1),
						sourceDigest: extPool[0],
						slot: i,
					};
				}

				const preimage = vertexCanonicalBytes(vertexObj);
				const digestBytes = digestReceivedVertexPreimage(preimage);
				const vertexDigest = hex(digestBytes);
				const kp = keyPairs[i % keyPairs.length];
				const detachedSignature = i === 0 ? new Uint8Array(sign(null, digestBytes, kp.privateKey)) : rng.nextBytes(64);
				seenDigests.push(vertexDigest);
				records.push(
					Object.freeze({
						ordinal: startOrdinal + i,
						vertexDigest,
						exactCanonicalPreimageBytes: preimage,
						detachedSignature,
					})
				);
			}

			const limits: ArchiveLimits = Object.freeze({
				maxSegmentBytes: 262_144,
				maxRecordsPerSegment: 64,
				chunkBytes: useSmallChunks ? 256 : 131_072,
				maxChunks: 64,
				maxSegments: 8,
			});

			const seg = buildArchiveSegmentV2({ objectId, epoch, records, limits });
			if (!useSmallChunks) {
				expect(seg.chunks).toHaveLength(2);
				expect(seg.chunks[1].bytes.byteLength).toBe(recordCount * 64);
			}

			const allChunks = new Map(seg.chunks.map((c) => [c.digest, c.bytes]));
			// Digest-only fast verification (archive-availability compatibility!)
			verifyArchiveSegmentDigestIntegrity({
				exactCanonicalDescriptorBytes: seg.exactCanonicalDescriptorBytes,
				expectedSegmentDigest: seg.segmentDigest,
				chunks: allChunks,
				limits,
			});

			// Full decode -> bit-exact canonical preimage & signature equality!
			const fullDecoded = readArchiveSegment({
				exactCanonicalDescriptorBytes: seg.exactCanonicalDescriptorBytes,
				expectedSegmentDigest: seg.segmentDigest,
				chunks: allChunks,
				limits,
			});
			expect(fullDecoded).toHaveLength(recordCount);
			for (let i = 0; i < recordCount; i++) {
				expect(fullDecoded[i].ordinal).toBe(records[i].ordinal);
				expect(fullDecoded[i].vertexDigest).toBe(records[i].vertexDigest);
				expect(compareBytes(fullDecoded[i].exactCanonicalPreimageBytes, records[i].exactCanonicalPreimageBytes)).toBe(
					0
				);
				expect(compareBytes(fullDecoded[i].detachedSignature, records[i].detachedSignature)).toBe(0);
			}
			// Genuine Ed25519 signature verification on record 0!
			expect(
				verify(
					null,
					digestReceivedVertexPreimage(fullDecoded[0].exactCanonicalPreimageBytes),
					keyPairs[0].publicKey,
					fullDecoded[0].detachedSignature
				)
			).toBe(true);

			// Content-only scrollback decode passing ONLY contentChunk(s) (ZERO signature chunks!)
			const plan = inspectArchiveSegmentChunkPlan({
				exactCanonicalDescriptorBytes: seg.exactCanonicalDescriptorBytes,
				expectedSegmentDigest: seg.segmentDigest,
				limits,
			});
			expect(plan.schemaVersion).toBe(2);
			expect(plan.signatureChunkDigests.length).toBeGreaterThanOrEqual(1);
			const contentOnlyChunks = new Map<string, Uint8Array>();
			for (const d of plan.contentChunkDigests) {
				contentOnlyChunks.set(d, requireFixture(allChunks.get(d)));
			}
			const contentDecoded = readArchiveSegmentContentOnly({
				exactCanonicalDescriptorBytes: seg.exactCanonicalDescriptorBytes,
				expectedSegmentDigest: seg.segmentDigest,
				chunks: contentOnlyChunks,
				limits,
			});
			expect(contentDecoded.schemaVersion).toBe(2);
			expect(contentDecoded.records).toHaveLength(recordCount);
			for (let i = 0; i < recordCount; i++) {
				expect(contentDecoded.records[i].ordinal).toBe(records[i].ordinal);
				expect(contentDecoded.records[i].vertexDigest).toBe(records[i].vertexDigest);
				expect(
					compareBytes(contentDecoded.records[i].exactCanonicalPreimageBytes, records[i].exactCanonicalPreimageBytes)
				).toBe(0);
			}
		}
	}, 60_000);

	it("supports mixed v1/v2 multi-epoch archives, content-only scrollback paging, full audit, and refuses every adversarial tamper", async () => {
		const objectId = "room:mixed-v1-v2-epochs";
		const limits: ArchiveLimits = Object.freeze({
			maxSegmentBytes: 65_536,
			maxRecordsPerSegment: 4,
			chunkBytes: 32_768,
			maxChunks: 16,
			maxSegments: 16,
		});

		let historySnapshot: AccumulatorSnapshot = new CompactMerkleAccumulator().snapshot();
		let archiveSnapshot: AccumulatorSnapshot = new CompactMerkleAccumulator().snapshot();
		let archiveRoot = EMPTY_ROOT_HEX;
		let previousEndOrdinal = -1;
		const allSegments: ArchiveSegment[] = [];
		const allLeaves: Uint8Array[] = [];
		const schemaPerEpoch = [1, 2, 1, 2] as const;

		for (let epoch = 0; epoch < schemaPerEpoch.length; epoch++) {
			const schemaVersion = schemaPerEpoch[epoch];
			const fx = makeEpochFixture({
				objectId,
				epoch,
				count: 6,
				previousHistorySnapshot: historySnapshot,
				archiveRoot,
			});
			const produced = await produceClosedEpochArchive({
				close: fx.close,
				sourceRecords: fx.sources,
				limits,
				schemaVersion,
			});
			const commitment = await deriveCloseSetHistoryCommitment(fx.close);
			historySnapshot = commitment.historySnapshot;

			let previousLastEntry:
				| { exactCanonicalEntryBytes: Uint8Array; proof: ReturnType<typeof inclusionProof> }
				| undefined;
			if (allLeaves.length > 0) {
				const priorTree = await buildMerkleTree(allLeaves);
				previousLastEntry = {
					exactCanonicalEntryBytes: allLeaves[allLeaves.length - 1],
					proof: inclusionProof(priorTree, allLeaves.length - 1),
				};
			}

			// deriveClosedEpochArchiveAppend & appendArchiveIndex both work identically for v1 and v2!
			const derived = await deriveClosedEpochArchiveAppend({
				archive: produced,
				expectedPreviousRoot: archiveRoot,
				previousSnapshot: archiveSnapshot,
				previousEndOrdinal,
				...(previousLastEntry === undefined ? {} : { previousLastEntry }),
				limits,
			});
			const appended = await appendArchiveIndex({
				objectId,
				expectedPreviousRoot: archiveRoot,
				previousSnapshot: archiveSnapshot,
				previousEndOrdinal,
				...(previousLastEntry === undefined ? {} : { previousLastEntry }),
				segments: produced.segments,
				limits,
			});
			expect(derived.binding.targetArchiveIndexRoot).toBe(appended.root);
			archiveRoot = appended.root;
			archiveSnapshot = appended.snapshot;
			allSegments.push(...produced.segments);
			allLeaves.push(...produced.segments.map((s) => s.exactCanonicalIndexEntryBytes));
			previousEndOrdinal = produced.segments[produced.segments.length - 1].endOrdinal;
		}

		const tree = await buildMerkleTree(allLeaves);
		expect(hex(tree.root)).toBe(archiveRoot);

		// Build a smart page source honoring `readMode: "content-only"` (transfers ONLY contentChunk for v2!)
		const makeSource = (tamper?: "content" | "signature" | "swap"): UntrustedArchivePageSource => ({
			fetchLeafPage(req): Promise<UntrustedArchivePageFetchResult> {
				if (req.leafIndex >= allSegments.length) return Promise.resolve({ status: "uncommitted" });
				const seg = allSegments[req.leafIndex];
				const proof = inclusionProof(tree, req.leafIndex);
				const plan = inspectArchiveSegmentChunkPlan({
					exactCanonicalDescriptorBytes: seg.exactCanonicalDescriptorBytes,
					expectedSegmentDigest: seg.segmentDigest,
					limits,
				});
				const chunks = new Map<string, Uint8Array>();
				const wantDigests =
					req.readMode === "content-only" && plan.schemaVersion === 2
						? new Set(plan.contentChunkDigests)
						: new Set(seg.chunks.map((c) => c.digest));
				for (const ch of seg.chunks) {
					if (!wantDigests.has(ch.digest)) continue;
					const bytes = new Uint8Array(ch.bytes);
					if (tamper === "content" && ch.index === 0) bytes[bytes.byteLength - 1] ^= 0xff;
					if (tamper === "signature" && ch.index === seg.chunks.length - 1) bytes[0] ^= 0x01;
					chunks.set(ch.digest, bytes);
				}
				if (tamper === "swap" && allSegments.length > req.leafIndex + 1) {
					const other = allSegments[req.leafIndex + 1];
					chunks.set(seg.chunks[0].digest, new Uint8Array(other.chunks[0].bytes));
				}
				let chunkBytes = 0;
				for (const b of chunks.values()) chunkBytes += b.byteLength;
				return Promise.resolve({
					status: "ok",
					page: {
						exactCanonicalEntryBytes: seg.exactCanonicalIndexEntryBytes,
						proof,
						exactCanonicalDescriptorBytes: seg.exactCanonicalDescriptorBytes,
						chunks,
					},
					transferredBytes:
						seg.exactCanonicalIndexEntryBytes.byteLength +
						proof.auditPath.length * 32 +
						seg.exactCanonicalDescriptorBytes.byteLength +
						chunkBytes,
				});
			},
		});

		const pin = {
			objectId,
			epoch: 4,
			archiveIndexRoot: archiveRoot,
			archiveIndexSize: allSegments.length,
			lastArchivedOrdinal: previousEndOrdinal,
		};

		// Find one v1 leaf and one v2 leaf.
		const v1Leaf = 0;
		const v2Leaf = allSegments.findIndex((s) => {
			const d = decodeCanonical(s.exactCanonicalDescriptorBytes) as Record<string, unknown>;
			return d.schemaVersion === 2;
		});
		expect(v2Leaf).toBeGreaterThan(0);

		const honestSource = makeSource();
		// Full audit works on BOTH v1 and v2 leaves!
		const fullV1 = await fetchVerifiedArchivePage({ pin, leafIndex: v1Leaf, source: honestSource, limits });
		const fullV2 = await fetchVerifiedArchivePage({ pin, leafIndex: v2Leaf, source: honestSource, limits });
		expect(fullV1.ok).toBe(true);
		expect(fullV2.ok).toBe(true);

		// Content-only scrollback works on BOTH v1 and v2 leaves, and transfers strictly fewer bytes on v2!
		const contentV1 = await fetchVerifiedArchiveContentPage({ pin, leafIndex: v1Leaf, source: honestSource, limits });
		const contentV2 = await fetchVerifiedArchiveContentPage({ pin, leafIndex: v2Leaf, source: honestSource, limits });
		expect(contentV1.ok).toBe(true);
		expect(contentV2.ok).toBe(true);
		if (fullV2.ok && contentV2.ok) {
			expect(contentV2.page.schemaVersion).toBe(2);
			expect(contentV2.page.transferredBytes).toBeLessThan(fullV2.page.transferredBytes);
			expect(fullV2.page.transferredBytes - contentV2.page.transferredBytes).toBe(fullV2.page.recordCount * 64);
			for (let i = 0; i < fullV2.page.records.length; i++) {
				expect(
					compareBytes(
						contentV2.page.records[i].exactCanonicalPreimageBytes,
						fullV2.page.records[i].exactCanonicalPreimageBytes
					)
				).toBe(0);
			}
		}

		// Bounded LRU content pager works seamlessly with hot edits & absorbing tombstones!
		const contentPager = createVerifiedArchiveContentPager<string>({
			objectId,
			maxCachePages: 2,
			limits,
			source: honestSource,
			extract: (rec) => {
				const dec = decodeCanonical(rec.exactCanonicalPreimageBytes) as Record<string, unknown>;
				const op = dec.operation as Record<string, unknown>;
				return { key: String(op.clientOperationId), value: String(op.text) };
			},
		});
		expect(contentPager.bootstrap(pin).ok).toBe(true);
		contentPager.applyOverlay({ kind: "edit", key: "e1-m0", value: "EDITED-IN-HOT", version: 2 });
		contentPager.applyOverlay({ kind: "tombstone", key: "e1-m1", version: 1 });
		contentPager.applyOverlay({ kind: "edit", key: "e1-m1", value: "MUST-NOT-RESURRECT", version: 99 });
		const paged = await contentPager.getPage(v2Leaf);
		expect(paged.ok).toBe(true);
		if (paged.ok) {
			expect(paged.items.find((it) => it.key === "e1-m0")).toMatchObject({ status: "edited", value: "EDITED-IN-HOT" });
			expect(paged.items.find((it) => it.key === "e1-m1")).toMatchObject({ status: "tombstoned" });
		}

		// Full pager also works across all mixed v1/v2 leaves!
		const fullPager = createVerifiedArchivePager<string>({
			objectId,
			maxCachePages: 2,
			limits,
			source: honestSource,
			extract: (rec) => ({ key: String(rec.ordinal), value: rec.vertexDigest }),
		});
		expect(fullPager.bootstrap(pin).ok).toBe(true);
		for (let i = 0; i < allSegments.length; i++) {
			expect((await fullPager.getPage(i)).ok).toBe(true);
			expect(verifyArchiveIndexEntry(allLeaves[i], inclusionProof(tree, i), archiveRoot)).toBe(true);
		}

		// Adversarial 1: Tampered contentChunk refused by BOTH content-only and full modes!
		const badContentSource = makeSource("content");
		expect(
			await fetchVerifiedArchiveContentPage({ pin, leafIndex: v2Leaf, source: badContentSource, limits })
		).toMatchObject({ ok: false, code: "ARCHIVE_PROOF_INVALID" });
		expect(await fetchVerifiedArchivePage({ pin, leafIndex: v2Leaf, source: badContentSource, limits })).toMatchObject({
			ok: false,
			code: "ARCHIVE_PROOF_INVALID",
		});

		// Adversarial 2: Tampered signatureChunk refused unconditionally in full audit mode!
		const badSigSource = makeSource("signature");
		expect(await fetchVerifiedArchivePage({ pin, leafIndex: v2Leaf, source: badSigSource, limits })).toMatchObject({
			ok: false,
			code: "ARCHIVE_PROOF_INVALID",
		});

		// Adversarial 3: Swapped chunk from another segment refused unconditionally!
		const swappedSource = makeSource("swap");
		expect(
			await fetchVerifiedArchiveContentPage({ pin, leafIndex: v2Leaf, source: swappedSource, limits })
		).toMatchObject({ ok: false, code: "ARCHIVE_PROOF_INVALID" });
		expect(await fetchVerifiedArchivePage({ pin, leafIndex: v2Leaf, source: swappedSource, limits })).toMatchObject({
			ok: false,
			code: "ARCHIVE_PROOF_INVALID",
		});

		// Adversarial 4: Truncated/corrupted raw chunks refused cleanly!
		const v2Seg = allSegments[v2Leaf];
		const truncatedChunk = v2Seg.chunks[0].bytes.slice(0, 10);
		expect(() =>
			decodeColumnarArchiveContentChunk({
				contentChunk: truncatedChunk,
				objectId,
				epoch: 1,
				startOrdinal: v2Seg.startOrdinal,
				recordCount: v2Seg.recordCount,
				maxDecompressedBytes: limits.maxSegmentBytes,
			})
		).toThrow();
	});

	it("encrypts v2 compressed columnar chunks before Phase 7c AEAD with per-chunk AAD, erasure, and measured speedup vs v1", async () => {
		const objectId = "room:phase7c-columnar-v2";
		const roomId = objectId;
		const limits: ArchiveLimits = Object.freeze({
			maxSegmentBytes: 1_048_576,
			maxRecordsPerSegment: 1_000,
			chunkBytes: 524_288,
			maxChunks: 8,
			maxSegments: 8,
		});

		const fx = makeEpochFixture({ objectId, epoch: 3, count: 1_000 });
		const archiveV1 = await produceClosedEpochArchive({
			close: fx.close,
			sourceRecords: fx.sources,
			limits,
			schemaVersion: 1,
		});
		const archiveV2 = await produceClosedEpochArchive({
			close: fx.close,
			sourceRecords: fx.sources,
			limits,
			schemaVersion: 2,
		});
		const segV1 = archiveV1.segments[0];
		const segV2 = archiveV2.segments[0];
		expect(segV2.chunks).toHaveLength(2);

		const v1Payload = new Uint8Array(segV1.chunks.reduce((s, c) => s + c.bytes.byteLength, 0));
		let off = 0;
		for (const c of segV1.chunks) {
			v1Payload.set(c.bytes, off);
			off += c.bytes.byteLength;
		}
		const v2ContentBytes = segV2.chunks[0].bytes.byteLength;
		const v2SigBytes = segV2.chunks[1].bytes.byteLength;
		expect(v2ContentBytes + v2SigBytes).toBeLessThan(v1Payload.byteLength / 5);

		const dek0 = generateSegmentDek();
		const dek1 = generateSegmentDek();
		const keyRing = new ArchiveKeyRing();
		keyRing.importSegmentKey({ roomId, epoch: 3, segmentIndex: 0, dek: dek0 });
		keyRing.importSegmentKey({ roomId, epoch: 3, segmentIndex: 1, dek: dek1 });

		// Encrypt v2 segment (compress-before-AEAD!) + sibling segment 1
		const envV2 = await encryptArchiveSegmentV2({
			roomId,
			objectId,
			epoch: 3,
			segmentIndex: 0,
			segment: segV2,
			dek: dek0,
		});
		const envV2Sibling = await encryptArchiveSegmentV2({
			roomId,
			objectId,
			epoch: 3,
			segmentIndex: 1,
			segment: segV2,
			dek: dek1,
		});
		const committedV2 = await commitEncryptedArchiveSegmentsV2([envV2, envV2Sibling]);

		// Blind mirror verification passes WITHOUT keys!
		expect(
			verifyEncryptedArchiveSegmentV2Blind({
				envelope: envV2,
				exactCanonicalEntryBytes: committedV2.entries[0],
				proof: committedV2.proofs[0],
				expectedArchiveRootDigest: committedV2.archiveRootDigest,
			})
		).toBe(true);

		// Decrypt full mode -> reconstruct bit-exact records & verify Ed25519 signature!
		const decFull = await decryptArchiveSegmentV2({
			envelope: envV2,
			keyRing,
			mode: "full",
			merkleVerification: {
				exactCanonicalEntryBytes: committedV2.entries[0],
				proof: committedV2.proofs[0],
				expectedArchiveRootDigest: committedV2.archiveRootDigest,
			},
		});
		expect(decFull.status).toBe("ok");
		if (decFull.status !== "ok" || decFull.signatureChunkBytes === null) throw new Error("expected full decrypt");
		expect(decFull.merkleVerified).toBe(true);
		const decodedFull = decodeColumnarArchiveSegmentChunks({
			contentChunk: decFull.contentChunkBytes,
			signatureChunk: decFull.signatureChunkBytes,
			objectId,
			epoch: 3,
			startOrdinal: segV2.startOrdinal,
			recordCount: segV2.recordCount,
			maxDecompressedBytes: limits.maxSegmentBytes,
		});
		expect(decodedFull.records).toHaveLength(1_000);
		expect(
			verify(
				null,
				digestReceivedVertexPreimage(decodedFull.records[0].exactCanonicalPreimageBytes),
				fx.keys[0].publicKey,
				decodedFull.records[0].detachedSignature
			)
		).toBe(true);

		// Decrypt content-only mode -> decrypts ONLY compact contentChunk (skips 64 KB signatureChunk!)
		const decContentOnly = await decryptArchiveSegmentV2({
			envelope: envV2,
			keyRing,
			mode: "content-only",
			merkleVerification: {
				exactCanonicalEntryBytes: committedV2.entries[0],
				proof: committedV2.proofs[0],
				expectedArchiveRootDigest: committedV2.archiveRootDigest,
			},
		});
		expect(decContentOnly.status).toBe("ok");
		if (decContentOnly.status !== "ok") throw new Error("expected content-only decrypt");
		expect(decContentOnly.signatureChunkBytes).toBeNull();
		const decodedContent = decodeColumnarArchiveContentChunk({
			contentChunk: decContentOnly.contentChunkBytes,
			objectId,
			epoch: 3,
			startOrdinal: segV2.startOrdinal,
			recordCount: segV2.recordCount,
			maxDecompressedBytes: limits.maxSegmentBytes,
		});
		expect(decodedContent.records).toHaveLength(1_000);
		expect(
			compareBytes(
				decodedContent.records[999].exactCanonicalPreimageBytes,
				decodedFull.records[999].exactCanonicalPreimageBytes
			)
		).toBe(0);

		// Per-chunk AAD binding: chunkIndex swap (0 <-> 1) or schemaVersion downgrade (2 -> 1) MUST fail AES-GCM!
		const nodeKey = await webcrypto.subtle.importKey("raw", dek0, { name: "AES-GCM" }, false, ["decrypt"]);
		const wrongChunkIndexAad = buildArchiveChunkAad({
			objectId,
			epoch: 3,
			startOrdinal: segV2.startOrdinal,
			chunkIndex: 1, // actual ciphertext was encrypted under chunkIndex: 0!
			schemaVersion: 2,
		});
		await expect(
			webcrypto.subtle.decrypt(
				{ name: "AES-GCM", iv: envV2.encryptedChunks[0].iv, additionalData: wrongChunkIndexAad },
				nodeKey,
				envV2.encryptedChunks[0].ciphertext
			)
		).rejects.toThrow();

		const downgradedVersionAad = buildArchiveChunkAad({
			objectId,
			epoch: 3,
			startOrdinal: segV2.startOrdinal,
			chunkIndex: 0,
			schemaVersion: 1, // downgrade from 2 -> 1!
		});
		await expect(
			webcrypto.subtle.decrypt(
				{ name: "AES-GCM", iv: envV2.encryptedChunks[0].iv, additionalData: downgradedVersionAad },
				nodeKey,
				envV2.encryptedChunks[0].ciphertext
			)
		).rejects.toThrow();

		// Duplicate IVs across chunk 0 and chunk 1 must be refused!
		const dupIv = new Uint8Array(12).fill(7);
		await expect(
			encryptArchiveSegmentV2({
				roomId,
				objectId,
				epoch: 3,
				segmentIndex: 0,
				segment: segV2,
				dek: dek0,
				ivs: [dupIv, dupIv],
			})
		).rejects.toThrow(/duplicate/i);

		// Cryptographic key erasure renders BOTH chunks irrecoverable while preserving Merkle root & sibling!
		eraseSegmentKey(keyRing, { roomId, epoch: 3, segmentIndex: 0, erasedAtMs: 1_791_662_500_000 });
		expect(
			verifyEncryptedArchiveSegmentV2Blind({
				envelope: envV2,
				exactCanonicalEntryBytes: committedV2.entries[0],
				proof: committedV2.proofs[0],
				expectedArchiveRootDigest: committedV2.archiveRootDigest,
			})
		).toBe(true);
		expect(
			await decryptArchiveSegmentV2({
				envelope: envV2,
				keyRing,
				mode: "full",
				merkleVerification: {
					exactCanonicalEntryBytes: committedV2.entries[0],
					proof: committedV2.proofs[0],
					expectedArchiveRootDigest: committedV2.archiveRootDigest,
				},
			})
		).toMatchObject({ status: "erased", merkleVerified: true });
		expect(
			await decryptArchiveSegmentV2({
				envelope: envV2,
				keyRing,
				mode: "content-only",
				merkleVerification: {
					exactCanonicalEntryBytes: committedV2.entries[0],
					proof: committedV2.proofs[0],
					expectedArchiveRootDigest: committedV2.archiveRootDigest,
				},
			})
		).toMatchObject({ status: "erased", merkleVerified: true });
		// Sibling segment 1 remains readable!
		expect(
			(
				await decryptArchiveSegmentV2({
					envelope: envV2Sibling,
					keyRing,
					mode: "full",
					merkleVerification: {
						exactCanonicalEntryBytes: committedV2.entries[1],
						proof: committedV2.proofs[1],
						expectedArchiveRootDigest: committedV2.archiveRootDigest,
					},
				})
			).status
		).toBe("ok");

		// Benchmark Phase 7c encrypt/decrypt throughput: v1 vs v2 (compress-before-AEAD)!
		const ITERS = 30;
		const benchKeyRing = new ArchiveKeyRing();
		benchKeyRing.importSegmentKey({ roomId, epoch: 3, segmentIndex: 0, dek: dek0 });
		const envV1Sample = await encryptArchiveSegment({
			roomId,
			epoch: 3,
			segmentIndex: 0,
			plaintextBytes: v1Payload,
			dek: dek0,
		});
		const committedV1 = await commitEncryptedArchiveSegments([envV1Sample]);
		expect(committedV1.treeSize).toBe(1);

		const tV1Enc0 = performance.now();
		for (let i = 0; i < ITERS; i++) {
			await encryptArchiveSegment({ roomId, epoch: 3, segmentIndex: 0, plaintextBytes: v1Payload, dek: dek0 });
		}
		const v1EncMs = performance.now() - tV1Enc0;

		const tV1Dec0 = performance.now();
		for (let i = 0; i < ITERS; i++) {
			const r = await decryptArchiveSegment({ envelope: envV1Sample, keyRing: benchKeyRing });
			if (r.status !== "ok") throw new Error("v1 decrypt failed");
		}
		const v1DecMs = performance.now() - tV1Dec0;

		const tV2Enc0 = performance.now();
		for (let i = 0; i < ITERS; i++) {
			await encryptArchiveSegmentV2({ roomId, objectId, epoch: 3, segmentIndex: 0, segment: segV2, dek: dek0 });
		}
		const v2EncMs = performance.now() - tV2Enc0;

		const tV2DecFull0 = performance.now();
		for (let i = 0; i < ITERS; i++) {
			const r = await decryptArchiveSegmentV2({ envelope: envV2, keyRing: benchKeyRing, mode: "full" });
			if (r.status !== "ok") throw new Error("v2 full decrypt failed");
		}
		const v2DecFullMs = performance.now() - tV2DecFull0;

		const tV2DecContent0 = performance.now();
		for (let i = 0; i < ITERS; i++) {
			const r = await decryptArchiveSegmentV2({ envelope: envV2, keyRing: benchKeyRing, mode: "content-only" });
			if (r.status !== "ok") throw new Error("v2 content decrypt failed");
		}
		const v2DecContentMs = performance.now() - tV2DecContent0;

		const v2CiphertextBytes = envV2.encryptedChunks.reduce((s, c) => s + c.ciphertext.byteLength, 0);
		console.info(
			`[PHASE7C-V1-VS-V2-BENCH] ${JSON.stringify({
				recordsPerSegment: 1000,
				iters: ITERS,
				v1CiphertextBytes: envV1Sample.ciphertext.byteLength,
				v2CiphertextBytes,
				v2ContentCiphertextBytes: envV2.encryptedChunks[0].ciphertext.byteLength,
				ciphertextReductionX: Number((envV1Sample.ciphertext.byteLength / v2CiphertextBytes).toFixed(2)),
				v1EncMs: Number(v1EncMs.toFixed(2)),
				v2EncMs: Number(v2EncMs.toFixed(2)),
				encSpeedupX: Number((v1EncMs / Math.max(0.01, v2EncMs)).toFixed(2)),
				v1DecMs: Number(v1DecMs.toFixed(2)),
				v2DecFullMs: Number(v2DecFullMs.toFixed(2)),
				v2DecContentOnlyMs: Number(v2DecContentMs.toFixed(2)),
				decFullSpeedupX: Number((v1DecMs / Math.max(0.01, v2DecFullMs)).toFixed(2)),
				decContentOnlySpeedupX: Number((v1DecMs / Math.max(0.01, v2DecContentMs)).toFixed(2)),
			})}`
		);
		expect(v2CiphertextBytes).toBeLessThan(envV1Sample.ciphertext.byteLength / 5);
	}, 60_000);

	it("covers Codex review hardening: creator Cut v2 certification, MAX_SAFE_INTEGER authorSequence, 600-char UTF-16 author, bounded v2 decrypt sizing, and async TOCTOU isolation", async () => {
		const objectId = "room:codex-hardening-v2";
		const limits: ArchiveLimits = Object.freeze({
			maxSegmentBytes: 131_072,
			maxRecordsPerSegment: 16,
			chunkBytes: 65_536,
			maxChunks: 8,
			maxSegments: 8,
		});

		// 1. Creator Cut certification (`captureCreatorArchiveAppendBinding` + `archiveAppendMatchesCut`) accepts v2 bindings!
		const fx = makeEpochFixture({ objectId, epoch: 0, count: 4 });
		const archiveV2 = await produceClosedEpochArchive({
			close: fx.close,
			sourceRecords: fx.sources,
			limits,
			schemaVersion: 2,
		});
		const appendPlan = await deriveClosedEpochArchiveAppend({
			archive: archiveV2,
			expectedPreviousRoot: EMPTY_ROOT_HEX,
			previousSnapshot: new CompactMerkleAccumulator().snapshot(),
			previousEndOrdinal: -1,
			limits,
		});
		const capturedBinding = captureCreatorArchiveAppendBinding(appendPlan.binding);
		expect(capturedBinding).toBeDefined();
		expect(
			archiveAppendMatchesCut(
				appendPlan.binding,
				{
					objectId,
					epoch: 0,
					previousAnchor: archiveV2.sourceAnchorDigest,
					closeSetRoot: archiveV2.closeSetRoot,
					historyRoot: archiveV2.historyRoot,
					previousHistorySize: 0,
					historySize: archiveV2.historySize,
					closeSetCount: archiveV2.historySize,
					archiveIndexRoot: appendPlan.binding.targetArchiveIndexRoot,
				},
				EMPTY_ROOT_HEX
			)
		).toBe(true);

		// 2. MAX_SAFE_INTEGER authorSequence & logicalTime + 600-char two-byte Unicode author (1,200 UTF-8 bytes, 600 UTF-16 units)
		const kp = generateKeyPairSync("ed25519");
		const unicodeAuthor = "é".repeat(600); // 600 UTF-16 code units, 1200 UTF-8 bytes (> 1024 bytes, <= 3072 bytes)
		expect(unicodeAuthor.length).toBe(600);
		expect(new TextEncoder().encode(unicodeAuthor).byteLength).toBe(1200);
		const anchor = "33".repeat(32);
		const maxSeqPreimage = vertexCanonicalBytes({
			kind: "drp-vertex",
			protocolMajor: 3,
			objectId,
			epoch: 1,
			anchor,
			author: unicodeAuthor,
			authorSequence: Number.MAX_SAFE_INTEGER,
			logicalTime: Number.MAX_SAFE_INTEGER,
			dependencies: [anchor],
			operation: { action: "message", text: "max-safe-seq + 1200B utf8 author" },
		});
		const maxSeqDigestBytes = digestReceivedVertexPreimage(maxSeqPreimage);
		const maxSeqDigest = hex(maxSeqDigestBytes);
		const maxSeqSig = new Uint8Array(sign(null, maxSeqDigestBytes, kp.privateKey));
		const maxSeqSeg = buildArchiveSegmentV2({
			objectId,
			epoch: 1,
			records: [
				{
					ordinal: 0,
					vertexDigest: maxSeqDigest,
					exactCanonicalPreimageBytes: maxSeqPreimage,
					detachedSignature: maxSeqSig,
				},
			],
			limits,
		});
		const restoredMaxSeq = readArchiveSegment({
			exactCanonicalDescriptorBytes: maxSeqSeg.exactCanonicalDescriptorBytes,
			expectedSegmentDigest: maxSeqSeg.segmentDigest,
			chunks: new Map(maxSeqSeg.chunks.map((c) => [c.digest, c.bytes])),
			limits,
		});
		expect(restoredMaxSeq).toHaveLength(1);
		expect(compareBytes(restoredMaxSeq[0].exactCanonicalPreimageBytes, maxSeqPreimage)).toBe(0);
		expect(
			verify(
				null,
				digestReceivedVertexPreimage(restoredMaxSeq[0].exactCanonicalPreimageBytes),
				kp.publicKey,
				restoredMaxSeq[0].detachedSignature
			)
		).toBe(true);

		// 3. Forged huge `plaintextByteLength` rejected BEFORE allocation (both Merkle and non-Merkle paths)!
		const dek = generateSegmentDek();
		const keyRing = new ArchiveKeyRing();
		keyRing.importSegmentKey({ roomId: objectId, epoch: 1, segmentIndex: 0, dek });
		const encEnv = await encryptArchiveSegmentV2({
			roomId: objectId,
			objectId,
			epoch: 1,
			segmentIndex: 0,
			segment: maxSeqSeg,
			dek,
		});
		const committed = await commitEncryptedArchiveSegmentsV2([encEnv]);

		const forgedLenEnv = {
			...encEnv,
			encryptedChunks: [
				{ ...encEnv.encryptedChunks[0], plaintextByteLength: 1_000_000_000 },
				encEnv.encryptedChunks[1],
			],
		};
		expect(
			await decryptArchiveSegmentV2({
				envelope: forgedLenEnv,
				keyRing,
				mode: "content-only",
			})
		).toMatchObject({ status: "error", code: "ENVELOPE_INVALID", merkleVerified: false });

		// 4. Async TOCTOU isolation on BOTH encrypt AND decrypt:
		// 4a: Mutating caller-owned plaintext & IV immediately after invoking encryptArchiveSegmentV2 MUST NOT alter ciphertext!
		const origChunk0Bytes = maxSeqSeg.chunks[0].bytes.slice();
		const mutableSrcChunk0 = maxSeqSeg.chunks[0].bytes.slice();
		const mutableSrcChunk1 = maxSeqSeg.chunks[1].bytes.slice();
		const mutableEncIv0 = new Uint8Array(12).fill(0x11);
		const mutableEncIv1 = new Uint8Array(12).fill(0x22);
		const encryptPromise = encryptArchiveSegmentV2({
			roomId: objectId,
			objectId,
			epoch: 1,
			segmentIndex: 0,
			segment: {
				startOrdinal: maxSeqSeg.startOrdinal,
				endOrdinal: maxSeqSeg.endOrdinal,
				recordCount: maxSeqSeg.recordCount,
				chunks: [
					{ index: 0, digest: maxSeqSeg.chunks[0].digest, bytes: mutableSrcChunk0 },
					{ index: 1, digest: maxSeqSeg.chunks[1].digest, bytes: mutableSrcChunk1 },
				],
			},
			dek,
			ivs: [mutableEncIv0, mutableEncIv1],
		});
		mutableSrcChunk0.fill(0x00);
		mutableEncIv0.fill(0x99);
		const isolatedEncEnv = await encryptPromise;
		const decIsolated = await decryptArchiveSegmentV2({
			envelope: isolatedEncEnv,
			keyRing,
			mode: "content-only",
		});
		expect(decIsolated.status).toBe("ok");
		if (decIsolated.status === "ok") {
			expect(compareBytes(decIsolated.contentChunkBytes, origChunk0Bytes)).toBe(0);
		}

		// 4b: Mutating caller-owned chunk buffers while WebCrypto decrypt is pending
		// MUST NOT corrupt or subvert a `merkleVerified: true` decrypt result!
		const mutableChunk0Ct = new Uint8Array(encEnv.encryptedChunks[0].ciphertext);
		const mutableChunk0Iv = new Uint8Array(encEnv.encryptedChunks[0].iv);
		const mutableEnv = {
			...encEnv,
			encryptedChunks: [
				{ ...encEnv.encryptedChunks[0], ciphertext: mutableChunk0Ct, iv: mutableChunk0Iv },
				encEnv.encryptedChunks[1],
			],
		};
		const decryptPromise = decryptArchiveSegmentV2({
			envelope: mutableEnv,
			keyRing,
			mode: "full",
			merkleVerification: {
				exactCanonicalEntryBytes: committed.entries[0],
				proof: committed.proofs[0],
				expectedArchiveRootDigest: committed.archiveRootDigest,
			},
		});
		// Immediately corrupt caller's buffers synchronously before WebCrypto microtask resolves!
		mutableChunk0Ct.fill(0xff);
		mutableChunk0Iv.fill(0xaa);
		const toctouRes = await decryptPromise;
		expect(toctouRes.status).toBe("ok");
		if (toctouRes.status === "ok") {
			expect(toctouRes.merkleVerified).toBe(true);
			expect(compareBytes(toctouRes.contentChunkBytes, maxSeqSeg.chunks[0].bytes)).toBe(0);
		}

		// 5. Round-3 Codex P2s:
		// 5a: Foreign objectId/epoch vertex is rejected at encode time (never smuggled into raw fallback!)
		const foreignPreimage = vertexCanonicalBytes({
			kind: "drp-vertex",
			protocolMajor: 3,
			objectId: "room:foreign-object",
			epoch: 1,
			anchor,
			author: "aa".repeat(32),
			authorSequence: 0,
			logicalTime: 1,
			dependencies: [anchor],
			operation: { action: "message", text: "foreign" },
		});
		const foreignDigestBytes = digestReceivedVertexPreimage(foreignPreimage);
		expect(() =>
			buildArchiveSegmentV2({
				objectId,
				epoch: 1,
				records: [
					{
						ordinal: 0,
						vertexDigest: hex(foreignDigestBytes),
						exactCanonicalPreimageBytes: foreignPreimage,
						detachedSignature: new Uint8Array(64),
					},
				],
				limits,
			})
		).toThrow(/valid vertex for this objectId\/epoch/);

		// 5b: Tight maxChunks splits v2 segments cleanly instead of throwing during produceClosedEpochArchive!
		const fxTight = makeEpochFixture({ objectId, epoch: 2, count: 6 });
		const tightLimits: ArchiveLimits = Object.freeze({
			maxSegmentBytes: 65_536,
			maxRecordsPerSegment: 6,
			chunkBytes: 128,
			maxChunks: 4, // 2 records need 128B sig (1 chunk) + ~200B content (2 chunks) = 3 <= 4; 6 records would exceed 4!
			maxSegments: 8,
		});
		const tightArchive = await produceClosedEpochArchive({
			close: fxTight.close,
			sourceRecords: fxTight.sources,
			limits: tightLimits,
			schemaVersion: 2,
		});
		expect(tightArchive.segments.length).toBeGreaterThan(1);
		for (const seg of tightArchive.segments) {
			expect(seg.chunks.length).toBeLessThanOrEqual(tightLimits.maxChunks);
			const restored = readArchiveSegment({
				exactCanonicalDescriptorBytes: seg.exactCanonicalDescriptorBytes,
				expectedSegmentDigest: seg.segmentDigest,
				chunks: new Map(seg.chunks.map((c) => [c.digest, c.bytes])),
				limits: tightLimits,
			});
			expect(restored.length).toBe(seg.recordCount);
		}

		// 6. Round-4 Codex hardening:
		// 6a: RFC 1951 unused padding bits in the final byte accepted consistently by BOTH native and pure inflaters!
		// Empty fixed-Huffman stream is BFINAL=1, BTYPE=01, EOB(256)=0000000 (10 bits -> 2 bytes, top 6 bits unused).
		const streamWithNonZeroPadding = Uint8Array.of(0x03, 0xfc); // top 6 padding bits set to 1
		expect(decompressDeflateRawBounded(streamWithNonZeroPadding, 16)).toEqual(new Uint8Array(0));
		expect(inflateRawBoundedPure(streamWithNonZeroPadding, 16)).toEqual(new Uint8Array(0));

		// 6b: Node Buffer input to decodeColumnarArchiveSegmentChunks returns isolated owned Uint8Array signatures!
		const bufSig = Buffer.from(maxSeqSeg.chunks[1].bytes);
		const decodedFromBuffer = decodeColumnarArchiveSegmentChunks({
			contentChunk: maxSeqSeg.chunks[0].bytes,
			signatureChunk: bufSig,
			objectId,
			epoch: 1,
			startOrdinal: 0,
			recordCount: 1,
			maxDecompressedBytes: limits.maxSegmentBytes,
		});
		const expectedSigCopy = maxSeqSeg.chunks[1].bytes.slice();
		bufSig.fill(0x00);
		expect(compareBytes(decodedFromBuffer.records[0].detachedSignature, expectedSigCopy)).toBe(0);

		// 6c: Exact columnar packing fits compressed epoch into maxSegments: 1 even when raw v1 preimages exceed maxSegmentBytes!
		const fxCompact = makeEpochFixture({ objectId, epoch: 3, count: 10 });
		const rawPreimagesBytes = fxCompact.sources.reduce((s, r) => s + r.exactCanonicalPreimageBytes.byteLength, 0);
		// Pick a tight maxSegmentBytes smaller than rawPreimagesBytes + 640 so naive raw estimator would split to 2+ segments,
		// while actual compressed columnar v2 fits comfortably in 1 segment!
		const compactLimits: ArchiveLimits = Object.freeze({
			maxSegmentBytes: Math.max(2048, Math.floor(rawPreimagesBytes * 0.7)),
			maxRecordsPerSegment: 10,
			chunkBytes: Math.max(2048, Math.floor(rawPreimagesBytes * 0.7)),
			maxChunks: 4,
			maxSegments: 1,
		});
		const singleSegV2 = await produceClosedEpochArchive({
			close: fxCompact.close,
			sourceRecords: fxCompact.sources,
			limits: compactLimits,
			schemaVersion: 2,
		});
		expect(singleSegV2.segments).toHaveLength(1);
		expect(
			readArchiveSegment({
				exactCanonicalDescriptorBytes: singleSegV2.segments[0].exactCanonicalDescriptorBytes,
				expectedSegmentDigest: singleSegV2.segments[0].segmentDigest,
				chunks: new Map(singleSegV2.segments[0].chunks.map((c) => [c.digest, c.bytes])),
				limits: compactLimits,
			})
		).toHaveLength(10);

		// 7. Round-5 Codex hardening: mutating the exported ARCHIVE_COLUMNAR_MAGIC does NOT alter codec wire format!
		const savedMagicByte0 = ARCHIVE_COLUMNAR_MAGIC[0];
		try {
			ARCHIVE_COLUMNAR_MAGIC[0] = savedMagicByte0 ^ 0xff;
			const afterMutSeg = buildArchiveSegmentV2({
				objectId,
				epoch: 1,
				records: [
					{
						ordinal: 0,
						vertexDigest: maxSeqDigest,
						exactCanonicalPreimageBytes: maxSeqPreimage,
						detachedSignature: maxSeqSig,
					},
				],
				limits,
			});
			expect(afterMutSeg.segmentDigest).toBe(maxSeqSeg.segmentDigest);
			expect(
				readArchiveSegment({
					exactCanonicalDescriptorBytes: maxSeqSeg.exactCanonicalDescriptorBytes,
					expectedSegmentDigest: maxSeqSeg.segmentDigest,
					chunks: new Map(maxSeqSeg.chunks.map((c) => [c.digest, c.bytes])),
					limits,
				})
			).toHaveLength(1);
		} finally {
			ARCHIVE_COLUMNAR_MAGIC[0] = savedMagicByte0;
		}
	});
});
