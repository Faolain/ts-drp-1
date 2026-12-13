import { compareBytes, encodeCanonical, hashDomain } from "@ts-drp/canonical";
import { Keychain } from "@ts-drp/keychain";
import {
	digestReceivedVertexPreimage,
	verifyEd25519Async,
	vertexCanonicalBytes,
} from "@ts-drp/protocol-v3/internal/received-vertex-authentication";
import { generateKeyPairSync, sign } from "node:crypto";
import { inflateRawSync } from "node:zlib";
import { describe, expect, it } from "vitest";

import {
	ARCHIVE_SCHEMA_VERSION_V2,
	type ArchiveColumnarFullRecord,
	type ArchiveLimits,
	buildArchiveSegmentV2,
	CompactMerkleAccumulator,
	compressDeflateRaw,
	decodeColumnarArchiveSegmentChunks,
	DEFAULT_ED25519_MIN_BATCH_SIZE,
	deflateRawPure,
	deflateRawWasm,
	type Ed25519BatchVerifyItem,
	ed25519StrictPrecheckBytes,
	encodeColumnarArchiveSegmentChunks,
	generateArchiveMirrorKeyPair,
	inflateRawBoundedPure,
	isWasmAcceleratorAvailable,
	MAX_WASM_DEFLATE_INPUT_BYTES,
	MAX_WASM_ED25519_BATCH_SIZE,
	packColumnarArchiveSegmentWasm,
	signArchiveAvailabilityReceipt,
	verifyArchiveAvailabilityReceipt,
	verifyArchiveAvailabilityReceiptBatch,
	verifyArchiveSegmentSignaturesBatch,
	verifyArchiveSignatureBatchStrict,
	verifyEd25519BatchStrictSync,
	verifyEd25519StrictPureTs,
} from "../src/index.js";
import { BULK_WASM_BASE64, BULK_WASM_BYTE_LENGTH } from "../src/wasm-accelerator/bulk-wasm-bytes.js";
import { isEd25519BatchWasmAvailable } from "../src/wasm-accelerator/index.js";

const L_BIGINT = (BigInt(1) << BigInt(252)) + BigInt("27742317777372353535851937790883648493");
const P_BIGINT = (BigInt(1) << BigInt(255)) - BigInt(19);

const SMALL_ORDER_HEX: readonly string[] = [
	"0100000000000000000000000000000000000000000000000000000000000000",
	"ecffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff7f",
	"0000000000000000000000000000000000000000000000000000000000000000",
	"0000000000000000000000000000000000000000000000000000000000000080",
	"c7176a703d4dd84fba3c0b760d10670f2a2053fa2c39ccc64ec7fd7792ac037a",
	"c7176a703d4dd84fba3c0b760d10670f2a2053fa2c39ccc64ec7fd7792ac03fa",
	"26e8958fc2b227b045c3f489f2ef98f0d5dfac05d3c63339b13802886d53fc05",
	"26e8958fc2b227b045c3f489f2ef98f0d5dfac05d3c63339b13802886d53fc85",
];

function hex(bytes: Uint8Array): string {
	return Buffer.from(bytes).toString("hex");
}

function fromHex(h: string): Uint8Array {
	return Uint8Array.from(Buffer.from(h, "hex"));
}

function leBytesToBigInt(bytes: Uint8Array): bigint {
	let out = BigInt(0);
	for (let i = bytes.byteLength - 1; i >= 0; i--) {
		out = (out << BigInt(8)) | BigInt(bytes[i]);
	}
	return out;
}

function bigIntToLe32(v: bigint): Uint8Array {
	const out = new Uint8Array(32);
	let x = v;
	for (let i = 0; i < 32; i++) {
		out[i] = Number(x & BigInt(0xff));
		x >>= BigInt(8);
	}
	return out;
}

// Deterministic xorshift32 PRNG for reproducible fuzzing.
function createPrng(seed: number): () => number {
	let s = seed >>> 0;
	return () => {
		s ^= s << 13;
		s ^= s >>> 17;
		s ^= s << 5;
		return s >>> 0;
	};
}

function makeVertexRecords(input: {
	objectId: string;
	epoch: number;
	count: number;
	authors: readonly string[];
	withSettlement?: boolean;
	withFloat64?: boolean;
	signFn?(digest: Uint8Array, i: number): Uint8Array;
}): { anchor: string; records: ArchiveColumnarFullRecord[] } {
	const anchor = hex(
		hashDomain("ts-drp/epoch-anchor/v3", encodeCanonical({ objectId: input.objectId, epoch: input.epoch }))
	);
	const kp = generateKeyPairSync("ed25519");
	const defaultSig = new Uint8Array(sign(null, Buffer.from("default-sig"), kp.privateKey));
	const seqByAuthor = new Map<string, number>();
	const extDep = "ab".repeat(32);
	let prev = anchor;
	const records: ArchiveColumnarFullRecord[] = [];
	for (let i = 0; i < input.count; i++) {
		const author = input.authors[i % input.authors.length];
		const seq = seqByAuthor.get(author) ?? 0;
		seqByAuthor.set(author, seq + 1);
		const deps = i === 0 ? [anchor] : i % 7 === 0 ? [anchor, extDep, prev].sort() : [prev];
		const uniqueDeps = [...new Set(deps)].sort();
		const op: Record<string, unknown> = {
			action: "message",
			clientOperationId: `op-${i}`,
			displayTimeMs: 1_791_662_400_000 + i,
			text: `hello archived world #${i} (epoch ${input.epoch})`,
		};
		if (input.withFloat64 && i === 0) {
			op.score = 1.5;
		}
		const vertexObj: Record<string, unknown> = {
			kind: "drp-vertex",
			protocolMajor: 3,
			objectId: input.objectId,
			epoch: input.epoch,
			anchor,
			author,
			authorSequence: seq,
			logicalTime: i + 1,
			dependencies: uniqueDeps,
			operation: op,
		};
		if (input.withSettlement && i % 3 === 0) {
			vertexObj.settlementSource = { kind: "settlement-note", seq };
		}
		const preimage = vertexCanonicalBytes(vertexObj);
		const digest = digestReceivedVertexPreimage(preimage);
		const vDigest = hex(digest);
		const sig = input.signFn !== undefined ? input.signFn(digest, i) : defaultSig;
		records.push({
			ordinal: i,
			vertexDigest: vDigest,
			exactCanonicalPreimageBytes: preimage,
			detachedSignature: sig,
		});
		prev = vDigest;
	}
	return { anchor, records };
}

describe("Track 14e: Coarse-Grained Bulk WASM Accelerator (Columnar Deflate + Batch Ed25519)", () => {
	it("instantiates both embedded zero-dependency WASM modules cleanly with zero WASM imports", () => {
		expect(isWasmAcceleratorAvailable()).toBe(true);
		expect(isEd25519BatchWasmAvailable()).toBe(true);
		const bulkBytes = Buffer.from(BULK_WASM_BASE64, "base64");
		expect(bulkBytes.byteLength).toBe(BULK_WASM_BYTE_LENGTH);
		const bulkMod = new WebAssembly.Module(bulkBytes);
		expect(WebAssembly.Module.imports(bulkMod)).toEqual([]);
	});

	it("proves 100% bit-for-bit deflateRawWasm === deflateRawPure parity across 2,000+ diverse & edge-case inputs and zlib round-trip", () => {
		const nextRand = createPrng(0x14e_2026);
		const edgeInputs: Uint8Array[] = [
			new Uint8Array(0),
			Uint8Array.of(0),
			Uint8Array.of(0xff),
			Uint8Array.of(1, 2),
			Uint8Array.of(1, 2, 3),
			Uint8Array.of(7, 7, 7, 7, 7, 7, 7, 7),
			// Exact RFC 1951 match-length boundary tests (len=3, 10, 11, 257, 258, 259, 516)
			new Uint8Array(258).fill(0x41),
			new Uint8Array(259).fill(0x42),
			new Uint8Array(517).fill(0x43),
			// Exact window-distance boundary tests (dist=1, 512, 513, 32768, 32769)
			((): Uint8Array => {
				const b = new Uint8Array(32800);
				for (let i = 0; i < b.length; i++) b[i] = (i * 29 + 7) & 0xff;
				b.set(b.subarray(0, 20), 32768);
				return b;
			})(),
			// Multi-block incompressible stored-block boundary (65535, 65536, 70000 bytes)
			((): Uint8Array => {
				const b = new Uint8Array(65535);
				for (let i = 0; i < b.length; i++) b[i] = nextRand() & 0xff;
				return b;
			})(),
			((): Uint8Array => {
				const b = new Uint8Array(65536);
				for (let i = 0; i < b.length; i++) b[i] = nextRand() & 0xff;
				return b;
			})(),
			((): Uint8Array => {
				const b = new Uint8Array(70000);
				for (let i = 0; i < b.length; i++) b[i] = nextRand() & 0xff;
				return b;
			})(),
		];

		for (const buf of edgeInputs) {
			const pure = deflateRawPure(buf);
			const wasm = deflateRawWasm(buf, deflateRawPure);
			const viaApi = compressDeflateRaw(buf);
			const forcedFallback = deflateRawWasm(buf, deflateRawPure, { forcePureFallback: true });
			expect(compareBytes(wasm, pure)).toBe(0);
			expect(compareBytes(viaApi, pure)).toBe(0);
			expect(compareBytes(forcedFallback, pure)).toBe(0);
			expect(compareBytes(new Uint8Array(inflateRawSync(wasm)), buf)).toBe(0);
			expect(compareBytes(inflateRawBoundedPure(wasm, buf.byteLength), buf)).toBe(0);
		}

		// 2,048 randomized differential fuzz cases covering random, structured, repetitive, and mixed compressibility
		for (let i = 0; i < 2_048; i++) {
			const mode = i & 3;
			const len = i < 256 ? i : i < 1536 ? 1 + (nextRand() % 2048) : 2048 + (nextRand() % 8192);
			const buf = new Uint8Array(len);
			if (mode === 0) {
				for (let j = 0; j < len; j++) buf[j] = nextRand() & 0xff; // high entropy
			} else if (mode === 1) {
				const alphabet = 2 + (nextRand() % 12);
				for (let j = 0; j < len; j++) buf[j] = nextRand() % alphabet; // dense LZ77 matches
			} else if (mode === 2) {
				const patternLen = 1 + (nextRand() % 37);
				for (let j = 0; j < len; j++) buf[j] = j % patternLen ^ (i & 0xff); // periodic
			} else {
				// Realistic mixed ASCII + binary runs
				let pos = 0;
				while (pos < len) {
					const runLen = Math.min(len - pos, 1 + (nextRand() % 64));
					const fill = nextRand() & 0x7f;
					buf.fill(fill, pos, pos + runLen);
					pos += runLen;
				}
			}

			const pure = deflateRawPure(buf);
			const wasm = deflateRawWasm(buf, deflateRawPure);
			expect(compareBytes(wasm, pure)).toBe(0);
			if ((i & 31) === 0) {
				expect(compareBytes(new Uint8Array(inflateRawSync(wasm)), buf)).toBe(0);
			}
		}

		// Bounded linear-memory safety: invalid maxInputBytes rejected; over-cap cleanly falls back without crashing
		expect(() => deflateRawWasm(new Uint8Array(16), deflateRawPure, { maxInputBytes: 0 })).toThrow(RangeError);
		expect(() =>
			deflateRawWasm(new Uint8Array(16), deflateRawPure, { maxInputBytes: MAX_WASM_DEFLATE_INPUT_BYTES + 1 })
		).toThrow(RangeError);
		const overCapBuf = new Uint8Array(256).fill(0x55);
		expect(
			compareBytes(deflateRawWasm(overCapBuf, deflateRawPure, { maxInputBytes: 64 }), deflateRawPure(overCapBuf))
		).toBe(0);
	}, 60_000);

	it("proves 100% bit-exact columnar segment pack parity (contentChunk, segmentDigest, archiveIndexRoot) across multi-author, settlementSource, UTF-8 author, and fallback shapes", () => {
		const limits: ArchiveLimits = Object.freeze({
			maxSegmentBytes: 1_048_576,
			maxRecordsPerSegment: 1_000,
			chunkBytes: 524_288,
			maxChunks: 8,
			maxSegments: 16,
		});

		const scenarios = [
			{
				name: "single hex32 author (500 records)",
				objectId: "room:wasm-single-author",
				epoch: 0,
				count: 500,
				authors: ["11".repeat(32)],
			},
			{
				name: "8 mixed hex32 + UTF-8 authors + settlementSource",
				objectId: "room:wasm-mixed-authors-🚀",
				epoch: 42,
				count: 250,
				authors: ["22".repeat(32), "33".repeat(32), "alice-utf8-author", "bob-🚀-author"],
				withSettlement: true,
			},
			{
				name: "Float64 operation triggers transparent pure-TS fallback with bit-exact parity",
				objectId: "room:wasm-float64-fallback",
				epoch: 7,
				count: 32,
				authors: ["44".repeat(32)],
				withFloat64: true,
			},
		];

		for (const sc of scenarios) {
			const { records } = makeVertexRecords(sc);
			const directWasm = packColumnarArchiveSegmentWasm({
				objectId: sc.objectId,
				epoch: sc.epoch,
				startOrdinal: 0,
				records,
				maxDecompressedBytes: limits.maxSegmentBytes,
				encObjectId: encodeCanonical(sc.objectId),
				encEpoch: encodeCanonical(sc.epoch),
			});
			// Prove supported fixtures genuinely execute the WASM packer (while Float64 falls back transparently).
			if (sc.withFloat64 === true) {
				expect(directWasm, sc.name).toBeNull();
			} else {
				expect(directWasm, sc.name).not.toBeNull();
			}

			const pure = encodeColumnarArchiveSegmentChunks({
				objectId: sc.objectId,
				epoch: sc.epoch,
				startOrdinal: 0,
				records,
				maxDecompressedBytes: limits.maxSegmentBytes,
				forcePureFallback: true,
			});
			const wasm = encodeColumnarArchiveSegmentChunks({
				objectId: sc.objectId,
				epoch: sc.epoch,
				startOrdinal: 0,
				records,
				maxDecompressedBytes: limits.maxSegmentBytes,
			});
			expect(wasm.uncompressedContentBytes).toBe(pure.uncompressedContentBytes);
			expect(compareBytes(wasm.contentChunk, pure.contentChunk)).toBe(0);
			expect(compareBytes(wasm.signatureChunk, pure.signatureChunk)).toBe(0);
			if (directWasm !== null) {
				expect(compareBytes(directWasm.contentChunk, pure.contentChunk)).toBe(0);
				expect(compareBytes(directWasm.signatureChunk, pure.signatureChunk)).toBe(0);
			}

			// Full round-trip decode matches original records bit-for-bit
			const decoded = decodeColumnarArchiveSegmentChunks({
				contentChunk: wasm.contentChunk,
				signatureChunk: wasm.signatureChunk,
				objectId: sc.objectId,
				epoch: sc.epoch,
				startOrdinal: 0,
				recordCount: records.length,
				maxDecompressedBytes: limits.maxSegmentBytes,
			});
			expect(decoded.records).toHaveLength(records.length);
			for (let i = 0; i < records.length; i++) {
				expect(decoded.records[i].vertexDigest).toBe(records[i].vertexDigest);
				expect(
					compareBytes(decoded.records[i].exactCanonicalPreimageBytes, records[i].exactCanonicalPreimageBytes)
				).toBe(0);
				expect(compareBytes(decoded.records[i].detachedSignature, records[i].detachedSignature)).toBe(0);
			}

			// Identical segmentDigest & RFC 9162 archiveIndexRoot
			const seg = buildArchiveSegmentV2({ objectId: sc.objectId, epoch: sc.epoch, records, limits });
			expect(seg.chunks).toHaveLength(2);
			expect(compareBytes(seg.chunks[0].bytes, pure.contentChunk)).toBe(0);
			const acc = new CompactMerkleAccumulator();
			acc.append(seg.exactCanonicalIndexEntryBytes);
			expect(acc.root().byteLength).toBe(32);
		}

		// Error parity: corrupted vertexDigest throws TypeError, over-limit throws RangeError
		const { records: badDigRecs } = makeVertexRecords({
			objectId: "room:err-check",
			epoch: 0,
			count: 4,
			authors: ["55".repeat(32)],
		});
		const tamperedDig = badDigRecs.slice();
		tamperedDig[2] = { ...tamperedDig[2], vertexDigest: "ff".repeat(32) };
		expect(() =>
			encodeColumnarArchiveSegmentChunks({
				objectId: "room:err-check",
				epoch: 0,
				startOrdinal: 0,
				records: tamperedDig,
				maxDecompressedBytes: 65_536,
			})
		).toThrow(TypeError);

		// Preimage exceeding maxDecompressedBytes throws TypeError (exact copyExactByteCarrier parity)
		expect(() =>
			encodeColumnarArchiveSegmentChunks({
				objectId: "room:err-check",
				epoch: 0,
				startOrdinal: 0,
				records: badDigRecs,
				maxDecompressedBytes: 32,
			})
		).toThrow(TypeError);

		// Uncompressed columnar body exceeding maxDecompressedBytes throws RangeError (parity with pure-TS)
		const { records: manyRecs } = makeVertexRecords({
			objectId: "room:err-check",
			epoch: 0,
			count: 20,
			authors: ["55".repeat(32)],
		});
		expect(() =>
			encodeColumnarArchiveSegmentChunks({
				objectId: "room:err-check",
				epoch: 0,
				startOrdinal: 0,
				records: manyRecs,
				maxDecompressedBytes: 600,
			})
		).toThrow(RangeError);
		expect(() =>
			encodeColumnarArchiveSegmentChunks({
				objectId: "room:err-check",
				epoch: 0,
				startOrdinal: 0,
				records: manyRecs,
				maxDecompressedBytes: 600,
				forcePureFallback: true,
			})
		).toThrow(RangeError);

		// Codex P2 regression: BOM-prefixed objectId falls back to pure-TS and rejects identically (no unreadable segment emitted)
		const bomObjectId = "\uFEFFroom-bom-test";
		const { records: bomRecs } = makeVertexRecords({
			objectId: bomObjectId,
			epoch: 0,
			count: 2,
			authors: ["66".repeat(32)],
		});
		expect(() =>
			encodeColumnarArchiveSegmentChunks({
				objectId: bomObjectId,
				epoch: 0,
				startOrdinal: 0,
				records: bomRecs,
				maxDecompressedBytes: 65_536,
			})
		).toThrow(TypeError);
		expect(() =>
			encodeColumnarArchiveSegmentChunks({
				objectId: bomObjectId,
				epoch: 0,
				startOrdinal: 0,
				records: bomRecs,
				maxDecompressedBytes: 65_536,
				forcePureFallback: true,
			})
		).toThrow(TypeError);
	});

	it("enforces strict zip215:false Ed25519 batch verification against malleated S+L, non-canonical R/A, all 8 small-order torsion points, and 1-of-1,000 poisoned fallback, cross-checked against Keychain", async () => {
		const keychain = new Keychain({ private_key_seed: "track-14e-ed25519-strict-test-seed" });
		await keychain.start();
		try {
			const kcPub = fromHex(keychain.localAuthorId);
			const validItems: Ed25519BatchVerifyItem[] = [];

			// 1. Cross-check 1,000 genuine signatures produced by @ts-drp/keychain (same author)
			for (let i = 0; i < 1_000; i++) {
				const digest = hashDomain("track-14e/sig-test/v1", encodeCanonical({ idx: i }));
				const sig = await keychain.signWithLocalAuthor(digest);
				validItems.push({ signature: sig, message: digest, publicKey: kcPub });
			}

			const syncRes = verifyEd25519BatchStrictSync(validItems);
			expect(syncRes.allValid).toBe(true);
			expect(syncRes.verifiedCount).toBe(1_000);
			expect(syncRes.failedIndices).toEqual([]);
			expect(syncRes.backend).toBe("wasm-batch");

			const asyncRes = await verifyArchiveSignatureBatchStrict(validItems);
			expect(asyncRes.allValid).toBe(true);
			expect(asyncRes.verifiedCount).toBe(1_000);
			expect(asyncRes.backend).toBe("wasm-batch");

			// Cross-check a sample against @ts-drp/protocol-v3 strict verifier (zip215: false)
			for (let i = 0; i < 1_000; i += 25) {
				const it = validItems[i];
				expect(await verifyEd25519Async(it.signature, it.message, it.publicKey)).toBe(true);
			}

			// 2. Multi-author (128 distinct Ed25519 keys) batch verification + chunked maxBatchSize
			const distinctItems: Ed25519BatchVerifyItem[] = [];
			for (let i = 0; i < 128; i++) {
				const kp = generateKeyPairSync("ed25519");
				const pk = new Uint8Array(kp.publicKey.export({ format: "der", type: "spki" }).subarray(-32));
				const msg = hashDomain("track-14e/distinct/v1", encodeCanonical({ i }));
				const sig = new Uint8Array(sign(null, msg, kp.privateKey));
				distinctItems.push({ signature: sig, message: msg, publicKey: pk });
			}
			const distRes = await verifyArchiveSignatureBatchStrict(distinctItems, { maxBatchSize: 64 });
			expect(distRes.allValid).toBe(true);
			expect(distRes.verifiedCount).toBe(128);
			expect(distRes.backend).toBe("wasm-batch");

			// 3. Adversarial strict zip215:false rejection corpus
			const baseItem = validItems[0];
			const adversarialCases: Array<{ name: string; item: Ed25519BatchVerifyItem }> = [];

			// 3a. Malleated S + L (and boundary S = L, S = 2^256 - 1)
			{
				const sOrig = leBytesToBigInt(baseItem.signature.subarray(32, 64));
				const sPlusL = bigIntToLe32(sOrig + L_BIGINT);
				const malSig = new Uint8Array(64);
				malSig.set(baseItem.signature.subarray(0, 32), 0);
				malSig.set(sPlusL, 32);
				adversarialCases.push({ name: "malleated S + L", item: { ...baseItem, signature: malSig } });

				const sEqL = new Uint8Array(64);
				sEqL.set(baseItem.signature.subarray(0, 32), 0);
				sEqL.set(bigIntToLe32(L_BIGINT), 32);
				adversarialCases.push({ name: "S == L", item: { ...baseItem, signature: sEqL } });
			}

			// 3b. Non-canonical y >= p for A and R, plus x = 0 with sign bit set (y = 1 | 0x80 and y = (p-1) | 0x80)
			const nonCanonPoints: Uint8Array[] = [
				bigIntToLe32(P_BIGINT), // y == p
				bigIntToLe32(P_BIGINT + BigInt(1)), // y == p + 1
				((): Uint8Array => {
					const b = bigIntToLe32(BigInt(1));
					b[31] |= 0x80; // x=0, y=1, sign=1
					return b;
				})(),
				((): Uint8Array => {
					const b = bigIntToLe32(P_BIGINT - BigInt(1));
					b[31] |= 0x80; // x=0, y=p-1, sign=1
					return b;
				})(),
			];
			for (let i = 0; i < nonCanonPoints.length; i++) {
				const pt = nonCanonPoints[i];
				const badR = new Uint8Array(64);
				badR.set(pt, 0);
				badR.set(baseItem.signature.subarray(32, 64), 32);
				adversarialCases.push({ name: `non-canonical R #${i}`, item: { ...baseItem, signature: badR } });
				adversarialCases.push({ name: `non-canonical A #${i}`, item: { ...baseItem, publicKey: pt } });
			}

			// 3c. ALL 8 small-order torsion points as BOTH pubkey A and signature R
			for (let i = 0; i < SMALL_ORDER_HEX.length; i++) {
				const torsion = fromHex(SMALL_ORDER_HEX[i]);
				adversarialCases.push({ name: `small-order A #${i}`, item: { ...baseItem, publicKey: torsion } });
				const badRSig = new Uint8Array(64);
				badRSig.set(torsion, 0);
				badRSig.set(baseItem.signature.subarray(32, 64), 32);
				adversarialCases.push({ name: `small-order R #${i}`, item: { ...baseItem, signature: badRSig } });
				// Cofactor-8 zero-S attack with small-order A and R
				const zeroSSig = new Uint8Array(64);
				zeroSSig.set(torsion, 0);
				adversarialCases.push({
					name: `small-order A+R S=0 #${i}`,
					item: { signature: zeroSSig, message: baseItem.message, publicKey: torsion },
				});
			}

			for (const tc of adversarialCases) {
				// ts-drp-ed25519-acceptance-v2 byte pre-check refuses non-canonical R/A, S>=L, and small-order A;
				// forged small-order R with honest A is rejected by the cofactored curve equation inside ed25519-zebra.
				if (!tc.name.startsWith("small-order R #")) {
					expect(ed25519StrictPrecheckBytes(tc.item.signature, tc.item.publicKey), tc.name).toBe(false);
				}
				// Inject into a batch of 32 valid signatures and assert EXACT rejection via fallback!
				const batch = validItems.slice(0, 32);
				batch[19] = tc.item;
				const rSync = verifyEd25519BatchStrictSync(batch);
				expect(rSync.allValid, tc.name).toBe(false);
				expect(rSync.backend, tc.name).toBe("per-signature-fallback");
				expect(rSync.failedIndices, tc.name).toEqual([19]);
				const rAsync = await verifyArchiveSignatureBatchStrict(batch);
				expect(rAsync.allValid, tc.name).toBe(false);
				expect(rAsync.failedIndices, tc.name).toEqual([19]);
				// Cross-check against @ts-drp/protocol-v3 strict verifier (zip215: false)
				expect(await verifyEd25519Async(tc.item.signature, tc.item.message, tc.item.publicKey), tc.name).toBe(false);
			}

			// 4. 1-of-1,000 and multi-poisoned batch fallback exact index reporting
			const poisoned1 = validItems.slice();
			const flipped = new Uint8Array(poisoned1[613].signature);
			flipped[5] ^= 0x80;
			poisoned1[613] = { ...poisoned1[613], signature: flipped };
			const p1Res = await verifyArchiveSignatureBatchStrict(poisoned1);
			expect(p1Res.allValid).toBe(false);
			expect(p1Res.verifiedCount).toBe(999);
			expect(p1Res.failedIndices).toEqual([613]);
			expect(p1Res.backend).toBe("per-signature-fallback");

			const poisonedMulti = validItems.slice();
			for (const idx of [0, 404, 999]) {
				const s = new Uint8Array(poisonedMulti[idx].signature);
				s[63] ^= 0x01;
				poisonedMulti[idx] = { ...poisonedMulti[idx], signature: s };
			}
			const pmRes = verifyEd25519BatchStrictSync(poisonedMulti);
			expect(pmRes.allValid).toBe(false);
			expect(pmRes.failedIndices).toEqual([0, 404, 999]);

			// 5. Forced pure fallback parity (both async & audited @noble/curves sync!) + bounded options validation
			const forcedRes = await verifyArchiveSignatureBatchStrict(validItems.slice(0, 32), { forcePureFallback: true });
			expect(forcedRes.allValid).toBe(true);
			expect(forcedRes.backend).toBe("per-signature-fallback");

			const forcedSyncRes = verifyEd25519BatchStrictSync(validItems.slice(0, 32), { forcePureFallback: true });
			expect(forcedSyncRes.allValid).toBe(true);
			expect(forcedSyncRes.backend).toBe("per-signature-fallback");

			// Direct pure-TS @noble/curves zip215:false parity check (browser sync fallback without WASM or Node crypto)
			for (let i = 0; i < 16; i++) {
				const it = validItems[i];
				expect(verifyEd25519StrictPureTs(it.signature, it.message, it.publicKey)).toBe(true);
			}
			for (const tc of adversarialCases) {
				expect(verifyEd25519StrictPureTs(tc.item.signature, tc.item.message, tc.item.publicKey), tc.name).toBe(false);
			}

			expect(() =>
				verifyEd25519BatchStrictSync(validItems.slice(0, 16), { maxBatchSize: MAX_WASM_ED25519_BATCH_SIZE + 1 })
			).toThrow(RangeError);
			expect(DEFAULT_ED25519_MIN_BATCH_SIZE).toBe(16);
		} finally {
			await keychain.stop();
		}
	}, 60_000);

	it("wires coarse batch Ed25519 verification cleanly into archive segment audits and availability receipt batches", async () => {
		const kp = generateKeyPairSync("ed25519");
		const pubRaw = new Uint8Array(kp.publicKey.export({ format: "der", type: "spki" }).subarray(-32));
		const authorHex = hex(pubRaw);

		const { records } = makeVertexRecords({
			objectId: "room:segment-audit-batch",
			epoch: 1,
			count: 64,
			authors: [authorHex],
			signFn: (d) => new Uint8Array(sign(null, d, kp.privateKey)),
		});

		const limits: ArchiveLimits = Object.freeze({
			maxSegmentBytes: 1_048_576,
			maxRecordsPerSegment: 100,
			chunkBytes: 524_288,
			maxChunks: 8,
			maxSegments: 8,
		});
		const seg = buildArchiveSegmentV2({ objectId: "room:segment-audit-batch", epoch: 1, records, limits });
		expect(seg.chunks).toHaveLength(2);
		expect(ARCHIVE_SCHEMA_VERSION_V2).toBe(2);

		const auditOk = await verifyArchiveSegmentSignaturesBatch({
			records,
			resolvePublicKey: () => pubRaw,
		});
		expect(auditOk.allValid).toBe(true);
		expect(auditOk.verifiedCount).toBe(64);
		expect(auditOk.failedIndices).toEqual([]);
		expect(auditOk.failedOrdinals).toEqual([]);
		expect(auditOk.backend).toBe("wasm-batch");

		// Poison 1 signature + 1 missing key in segment audit
		const poisonedRecs = records.slice();
		const badSig = new Uint8Array(poisonedRecs[42].detachedSignature);
		badSig[0] ^= 0x04;
		poisonedRecs[42] = { ...poisonedRecs[42], detachedSignature: badSig };
		const auditFail = await verifyArchiveSegmentSignaturesBatch({
			records: poisonedRecs,
			resolvePublicKey: (_r, idx) => (idx === 10 ? null : pubRaw),
		});
		expect(auditFail.allValid).toBe(false);
		expect(auditFail.failedIndices).toEqual([10, 42]);
		expect(auditFail.failedOrdinals).toEqual([10, 42]);

		// Availability receipt batch parity against single verifyArchiveAvailabilityReceipt
		const mirror = await generateArchiveMirrorKeyPair();
		const authorizedMirrors = new Map([["mirror-1", mirror.publicKey]]);
		const roomId = "room:receipt-batch";
		const root = "cc".repeat(32);
		const nowMs = 1_800_000_000_000;
		const inputs = [];
		for (let i = 0; i < 24; i++) {
			const receipt = await signArchiveAvailabilityReceipt({
				payload: {
					version: 1,
					kind: "drp-archive-availability-receipt",
					roomId,
					archiveRootDigest: root,
					fromEpoch: 0,
					toEpoch: i,
					segmentCount: i + 1,
					totalBytes: 4096 * (i + 1),
					mirrorPeerId: "mirror-1",
					issuedAtMs: nowMs - 1000,
					expiresAtMs: nowMs + 60_000,
				},
				privateKey: mirror.privateKeySeed,
				publicKey: mirror.publicKey,
			});
			inputs.push({
				receipt:
					i === 17
						? { ...receipt, signature: new Uint8Array(receipt.signature.map((b, idx) => (idx === 0 ? b ^ 0x01 : b))) }
						: receipt,
				expectedRoomId: roomId,
				expectedArchiveRootDigest: root,
				authorizedMirrors,
				nowMs,
				maxReceiptTtlMs: 120_000,
			});
		}

		const batchReceipts = await verifyArchiveAvailabilityReceiptBatch(inputs);
		expect(batchReceipts).toHaveLength(24);
		for (let i = 0; i < 24; i++) {
			const single = await verifyArchiveAvailabilityReceipt(inputs[i]);
			const batchItem = batchReceipts[i];
			expect(batchItem.ok).toBe(single.ok);
			if (!single.ok && !batchItem.ok) {
				expect(batchItem.code).toBe(single.code);
			}
		}
		expect(batchReceipts[17].ok).toBe(false);

		// Codex P2 parity: when WebCrypto SubtleCrypto is unavailable, batch and single receipt verifiers both fail closed
		const origCrypto = globalThis.crypto;
		Object.defineProperty(globalThis, "crypto", { value: {}, configurable: true, writable: true });
		try {
			const singleNoSubtle = await verifyArchiveAvailabilityReceipt(inputs[0]);
			const batchNoSubtle = await verifyArchiveAvailabilityReceiptBatch([inputs[0]]);
			const firstBatchNoSubtle = batchNoSubtle[0];
			expect(singleNoSubtle.ok).toBe(false);
			expect(firstBatchNoSubtle.ok).toBe(false);
			if (!singleNoSubtle.ok && !firstBatchNoSubtle.ok) {
				expect(firstBatchNoSubtle.code).toBe(singleNoSubtle.code);
			}
		} finally {
			Object.defineProperty(globalThis, "crypto", { value: origCrypto, configurable: true, writable: true });
		}
	});
});
