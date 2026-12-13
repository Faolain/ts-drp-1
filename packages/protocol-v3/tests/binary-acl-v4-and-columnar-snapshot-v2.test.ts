import { createHash } from "node:crypto";
import { deflateRawSync, inflateRawSync } from "node:zlib";
import { describe, expect, it } from "vitest";

import { compareBytes, encodeCanonical, hashDomain } from "../../canonical/src/index.js";
import {
	authorizeBinaryAclV4,
	authorizeBinaryAclV4Operation,
	BINARY_ACL_V4_ROLE_ADMIN,
	BINARY_ACL_V4_ROLE_FINALITY,
	BINARY_ACL_V4_ROLE_REFEREE,
	BINARY_ACL_V4_ROLE_WRITER,
	binaryAclV4Digest,
	binaryAclV4ToLatchedAclV3,
	decodeBinaryAclV4,
	deriveBinaryAclV4SignerSet,
	encodeBinaryAclV4,
	lookupBinaryAclV4Index,
	verifyAclV4EpochActivation,
} from "../src/binary-acl-v4.js";
import {
	COLUMNAR_SNAPSHOT_V2_MAGIC,
	decodeColumnarSnapshotV2,
	deflateSnapshotRawDeterministic,
	encodeColumnarSnapshotV2,
	inflateSnapshotRawBounded,
	inflateSnapshotRawBoundedPure,
	inspectColumnarSnapshotV2Header,
	isColumnarSnapshotV2Bytes,
	transcodeV1SnapshotPayloadToColumnarV2,
} from "../src/columnar-snapshot-v2.js";
import { compactFrontiersDigest, decodeCompactFrontiers, encodeCompactFrontiers } from "../src/compact-frontiers.js";
import { MINIZ_RFC1951_WASM_BASE64, MINIZ_RFC1951_WASM_BYTE_LENGTH } from "../src/internal/miniz-rfc1951-wasm-bytes.js";
import {
	authorizeLatchedAclOperation,
	authorizeLatchedApplicationWrite,
	authorizeLatchedEnvelopeAuthor,
	deriveNextLatchedSignerSet,
	type LatchedAclGroup,
	type LatchedAclOperation,
	type LatchedAclSnapshot,
	openCanonicalLatchedAclSnapshot,
} from "../src/latched-acl.js";

function detHex32(seed: string): string {
	return createHash("sha256").update(seed).digest("hex");
}

function makeV3Snapshot(
	writerCount: number,
	epoch = 1,
	permissionless = false,
	version: 1 | 2 | 3 = 3
): LatchedAclSnapshot {
	const rawAuthors = Array.from({ length: writerCount }, (_, i) => detHex32(`author:${epoch}:${i}`)).sort();
	const members = rawAuthors.map((author, idx) => {
		const groups: LatchedAclGroup[] =
			idx === 0
				? ["admin", "finality", "writer"]
				: idx === 1 && version !== 1
					? ["finality", "referee", "writer"]
					: ["writer"];
		const finalityKey =
			idx === 0 ? author : idx === 1 && version !== 1 ? detHex32(`finality-key:${epoch}:${idx}`) : null;
		return Object.freeze({ author, finalityKey, groups: Object.freeze(groups) });
	});
	return Object.freeze({
		epoch,
		kind: "drp-v3-latched-acl" as const,
		members: Object.freeze(members),
		objectId: "room:binary-acl-v4-unit",
		permissionless,
		version,
	});
}

describe("Binary-Digest ACL v4 unit & equivalence suite", () => {
	it("preserves exact bijection and authorization parity with drp-v3-latched-acl across versions & roles", () => {
		for (const version of [1, 2, 3] as const) {
			for (const permissionless of [false, true]) {
				const count = version === 3 ? 64 : 16;
				const v3 = makeV3Snapshot(count, 4, permissionless, version);
				const v3Bytes = encodeCanonical(v3);
				const v3Digest = Buffer.from(hashDomain("ts-drp/latched-acl/v3", v3Bytes)).toString("hex");
				const openedV3 = openCanonicalLatchedAclSnapshot({
					exactCanonicalLatchedAclBytes: v3Bytes,
					expectedAclDigest: v3Digest,
					expectedEpoch: v3.epoch,
					expectedObjectId: v3.objectId,
					...(version === 3 ? { expectedProfileId: "creator-trusted-settlement-v1" } : {}),
				});
				expect(openedV3.ok).toBe(true);
				if (!openedV3.ok) continue;

				const v4Bytes = encodeBinaryAclV4(v3);
				// Deterministic re-encoding with shuffled input order produces bit-identical bytes.
				const shuffledV4Bytes = encodeBinaryAclV4({
					...v3,
					members: [...v3.members].reverse(),
				});
				expect(compareBytes(v4Bytes, shuffledV4Bytes)).toBe(0);
				expect(v4Bytes.byteLength).toBeLessThan(v3Bytes.byteLength / 3);

				const v4Digest = binaryAclV4Digest(v4Bytes);
				const decoded = decodeBinaryAclV4(v4Bytes, {
					expectedAclDigest: v4Digest,
					expectedEpoch: v3.epoch,
					expectedObjectId: v3.objectId,
				});
				expect(decoded.ok).toBe(true);
				if (!decoded.ok) continue;

				// Lossless round-trip to canonical v3 bytes.
				const reconstructedV3 = binaryAclV4ToLatchedAclV3(decoded.acl);
				expect(reconstructedV3).toBeDefined();
				expect(compareBytes(encodeCanonical(reconstructedV3), v3Bytes)).toBe(0);

				// Exact signer set parity.
				expect(deriveBinaryAclV4SignerSet(decoded.acl)).toEqual(
					deriveNextLatchedSignerSet({ snapshot: openedV3.snapshot })
				);

				// Exact authorization parity for members and non-members.
				const outsider = detHex32("outsider:author");
				const candidates = [...v3.members.slice(0, 5).map((m) => m.author), outsider];
				for (const author of candidates) {
					const envV3 = authorizeLatchedEnvelopeAuthor({ author, snapshot: openedV3.snapshot });
					const envV4 = authorizeBinaryAclV4({ acl: decoded.acl, action: "envelope", author });
					expect(envV4).toEqual(envV3);

					const writeV3 = authorizeLatchedApplicationWrite({ author, snapshot: openedV3.snapshot });
					const writeV4 = authorizeBinaryAclV4({ acl: decoded.acl, action: "application-write", author });
					expect(writeV4).toEqual(writeV3);

					// Raw 32-byte lookup matches hex lookup.
					const rawBytes = new Uint8Array(Buffer.from(author, "hex"));
					expect(lookupBinaryAclV4Index(decoded.acl, rawBytes)).toBe(lookupBinaryAclV4Index(decoded.acl, author));
					expect(authorizeBinaryAclV4({ acl: decoded.acl, action: "application-write", author: rawBytes })).toEqual(
						writeV3
					);
				}

				// Exact ACL operation authorization parity.
				const ops: LatchedAclOperation[] = [
					{ actor: v3.members[0].author, group: "writer", kind: "grant", target: outsider },
					{ actor: v3.members[0].author, group: "admin", kind: "revoke", target: v3.members[1].author },
					{ actor: v3.members[0].author, finalityKey: detHex32("new-fk"), kind: "set-finality-key" },
					{ actor: v3.members[2].author, group: "writer", kind: "grant", target: outsider },
					{ actor: outsider, group: "admin", kind: "grant", target: outsider },
				];
				for (const operation of ops) {
					expect(authorizeBinaryAclV4Operation({ acl: decoded.acl, operation })).toEqual(
						authorizeLatchedAclOperation({ operation, snapshot: openedV3.snapshot })
					);
				}
			}
		}
	});

	it("enforces SB9-style epoch-boundary activation gate (rejects mid-epoch switch, premature v4, and downgrade)", () => {
		// Mid-epoch switch v3 -> v4 refused.
		expect(
			verifyAclV4EpochActivation({
				activationEpoch: 2,
				currentEpoch: 2,
				currentFormat: "v3",
				isMidEpoch: true,
				nextEpoch: 2,
				nextFormat: "v4",
			})
		).toEqual({ ok: false, reason: "mid-epoch-switch-forbidden" });

		// Premature activation before activationEpoch refused.
		expect(
			verifyAclV4EpochActivation({
				activationEpoch: 5,
				currentEpoch: 3,
				currentFormat: "v3",
				isMidEpoch: false,
				nextEpoch: 4,
				nextFormat: "v4",
			})
		).toEqual({ ok: false, reason: "activation-epoch-not-reached" });

		// Valid boundary activation at activationEpoch succeeds.
		expect(
			verifyAclV4EpochActivation({
				activationEpoch: 5,
				currentEpoch: 4,
				currentFormat: "v3",
				isMidEpoch: false,
				nextEpoch: 5,
				nextFormat: "v4",
			})
		).toEqual({ ok: true, activeFormat: "v4", activatedOnBoundary: true });

		// Monotonic latching: v4 -> v3 downgrade at boundary refused.
		expect(
			verifyAclV4EpochActivation({
				activationEpoch: 5,
				currentEpoch: 5,
				currentFormat: "v4",
				isMidEpoch: false,
				nextEpoch: 6,
				nextFormat: "v3",
			})
		).toEqual({ ok: false, reason: "acl-format-downgrade-forbidden" });

		// Non-adjacent epoch jump refused.
		expect(
			verifyAclV4EpochActivation({
				activationEpoch: 5,
				currentEpoch: 4,
				currentFormat: "v3",
				isMidEpoch: false,
				nextEpoch: 6,
				nextFormat: "v4",
			})
		).toEqual({ ok: false, reason: "non-adjacent-epoch" });
	});

	it("rejects malformed Binary ACL v4 carriers fail-closed (unsorted, duplicate, unknown role bits, trailing bytes, missing admin)", () => {
		const v3 = makeV3Snapshot(4, 2, false, 3);
		const valid = encodeBinaryAclV4(v3);

		// Invalid magic
		const badMagic = valid.slice();
		badMagic[0] = 0x42;
		expect(decodeBinaryAclV4(badMagic)).toEqual({ ok: false, reason: "invalid-magic" });

		// Reserved header flag bit
		const badFlags = valid.slice();
		badFlags[2] |= 0x80;
		expect(decodeBinaryAclV4(badFlags)).toEqual({ ok: false, reason: "invalid-flags" });

		// Trailing byte
		const trailing = new Uint8Array(valid.byteLength + 1);
		trailing.set(valid);
		expect(decodeBinaryAclV4(trailing)).toEqual({ ok: false, reason: "trailing-bytes" });

		// Truncated
		expect(decodeBinaryAclV4(valid.subarray(0, valid.byteLength - 1))).toEqual({ ok: false, reason: "truncated" });

		// Unknown role mask bit (0x40) on last member (writer-only, last byte of carrier)
		const badRole = valid.slice();
		badRole[badRole.byteLength - 1] |= 0x40;
		expect(decodeBinaryAclV4(badRole)).toEqual({ ok: false, reason: "invalid-role-mask" });

		// Unsorted / duplicate pubkeys: swap or overwrite last pubkey with previous pubkey
		const dupKey = valid.slice();
		const lastEntryStart = dupKey.byteLength - 33;
		const prevEntryStart = lastEntryStart - 33;
		dupKey.set(dupKey.subarray(prevEntryStart, prevEntryStart + 32), lastEntryStart);
		expect(decodeBinaryAclV4(dupKey)).toEqual({ ok: false, reason: "unsorted-or-duplicate-pubkey" });

		// Missing admin: encode throws
		expect(() =>
			encodeBinaryAclV4({
				epoch: 1,
				objectId: "room:no-admin",
				permissionless: false,
				members: [{ author: detHex32("w0"), roleMask: BINARY_ACL_V4_ROLE_WRITER }],
			})
		).toThrow(/admin/u);

		// Codex Pass 5 regression: 32-bit overflow roleMask (2^32 + 1) and extra bits with groups both fail closed.
		expect(() =>
			encodeBinaryAclV4({
				epoch: 1,
				objectId: "room:bad-mask",
				permissionless: false,
				members: [{ author: detHex32("w0"), roleMask: 2 ** 32 + 1 }],
			})
		).toThrow(/roleMask/u);
		expect(() =>
			encodeBinaryAclV4({
				epoch: 1,
				objectId: "room:bad-mask",
				permissionless: false,
				members: [{ author: detHex32("w0"), groups: ["admin"], roleMask: 0x41 }],
			})
		).toThrow(/roleMask/u);

		// Digest mismatch
		expect(decodeBinaryAclV4(valid, { expectedAclDigest: "0".repeat(64) })).toEqual({
			ok: false,
			reason: "digest-mismatch",
		});

		// Verify native 512-writer Binary ACL v4 works cleanly beyond v3's 256 cap.
		const members512 = Array.from({ length: 512 }, (_, i) => ({
			author: detHex32(`w512:${i}`),
			roleMask:
				i === 0
					? BINARY_ACL_V4_ROLE_ADMIN | BINARY_ACL_V4_ROLE_FINALITY | BINARY_ACL_V4_ROLE_WRITER
					: BINARY_ACL_V4_ROLE_WRITER | (i % 7 === 0 ? BINARY_ACL_V4_ROLE_REFEREE : 0),
		}));
		const acl512Bytes = encodeBinaryAclV4({
			compatVersion: 0,
			epoch: 10,
			members: members512,
			objectId: "room:scale-512",
			permissionless: false,
		});
		const acl512 = decodeBinaryAclV4(acl512Bytes);
		expect(acl512.ok).toBe(true);
		if (acl512.ok) {
			expect(acl512.acl.memberCount).toBe(512);
			expect(acl512Bytes.byteLength).toBeLessThan(17_200);
		}

		// Codex Pass 1 regression: worst-case 1,024-member ACL with 1,024 distinct explicit finality keys
		// and max-length 256-byte objectId decodes cleanly under default BINARY_ACL_V4_DEFAULT_MAX_BYTES.
		const members1024 = Array.from({ length: 1024 }, (_, i) => ({
			author: detHex32(`w1024-a:${i}`),
			finalityKey: detHex32(`w1024-fk:${i}`),
			roleMask: BINARY_ACL_V4_ROLE_ADMIN | BINARY_ACL_V4_ROLE_FINALITY | BINARY_ACL_V4_ROLE_WRITER,
		}));
		const maxObjId = "r".repeat(256);
		const acl1024Bytes = encodeBinaryAclV4({
			compatVersion: 0,
			epoch: 12,
			members: members1024,
			objectId: maxObjId,
			permissionless: false,
		});
		expect(acl1024Bytes.byteLength).toBeGreaterThan(65_536);
		const acl1024 = decodeBinaryAclV4(acl1024Bytes, { expectedEpoch: 12, expectedObjectId: maxObjId });
		expect(acl1024.ok).toBe(true);
		if (acl1024.ok) {
			expect(acl1024.acl.memberCount).toBe(1024);
		}
	});
});

describe("Compact ACL-Indexed Frontiers v4 unit & adversarial suite", () => {
	it("round-trips dense, sparse, null, MAX_SAFE_INTEGER, and headDigest frontiers and binds strictly to aclDigest", () => {
		const v3 = makeV3Snapshot(128, 7, false, 3);
		const aclRes = decodeBinaryAclV4(encodeBinaryAclV4(v3));
		expect(aclRes.ok).toBe(true);
		if (!aclRes.ok) return;
		const acl = aclRes.acl;

		// Dense 128-writer frontiers (including null and MAX_SAFE_INTEGER)
		const fullFrontiers = acl.members.map(
			(m, i) => [m.author, i === 0 ? null : i === 1 ? Number.MAX_SAFE_INTEGER : i * 17] as const
		);

		const denseBytes = encodeCompactFrontiers({ acl, frontiers: fullFrontiers });
		const decodedDense = decodeCompactFrontiers({
			acl,
			bytes: denseBytes,
			expectedDigest: compactFrontiersDigest(denseBytes),
		});
		expect(decodedDense.ok).toBe(true);
		if (!decodedDense.ok) return;
		expect(decodedDense.decoded.denseBitmaskMode).toBe(true);
		expect(decodedDense.decoded.frontiers).toEqual(fullFrontiers);

		// Sparse 4-writer frontiers with optional 32 B headDigests
		const sparseEntries = [0, 31, 64, 127].map((idx) => ({
			admittedAuthorSequence: idx * 5,
			author: acl.members[idx].author,
			headDigest: idx === 64 ? null : detHex32(`head:${idx}`),
		}));
		const sparseBytes = encodeCompactFrontiers({ acl, frontiers: sparseEntries });
		const decodedSparse = decodeCompactFrontiers({ acl, bytes: sparseBytes });
		expect(decodedSparse.ok).toBe(true);
		if (!decodedSparse.ok) return;
		expect(decodedSparse.decoded.denseBitmaskMode).toBe(false);
		expect(decodedSparse.decoded.hasHeadDigests).toBe(true);
		expect(
			decodedSparse.decoded.entries.map((e) => ({
				admittedAuthorSequence: e.admittedAuthorSequence,
				author: e.author,
				headDigest: e.headDigest,
			}))
		).toEqual(sparseEntries);

		// Dense 128-writer settlement frontiers (3-tuple [author, admissionEpoch, terminalThrough])
		// matching CreatorAuthorSettlementFrontier (Codex Pass 4 P1 regression).
		const settlementFrontiers128 = acl.members.map((m, i) => [m.author, i % 8, i === 0 ? null : i * 25] as const);
		const settlementBytes = encodeCompactFrontiers({ acl, frontiers: settlementFrontiers128 });
		const decodedSettlement = decodeCompactFrontiers({ acl, bytes: settlementBytes });
		expect(decodedSettlement.ok).toBe(true);
		if (!decodedSettlement.ok) return;
		expect(decodedSettlement.decoded.hasAdmissionEpochs).toBe(true);
		expect(decodedSettlement.decoded.settlementFrontiers).toEqual(settlementFrontiers128);
		expect(settlementBytes.byteLength).toBeLessThan(encodeCanonical(settlementFrontiers128).byteLength / 15);

		// Mixing 2-tuple issuance and 3-tuple settlement frontiers fails closed.
		expect(() =>
			encodeCompactFrontiers({
				acl,
				frontiers: [
					[acl.members[0].author, 1, 10],
					[acl.members[1].author, 20],
				],
			})
		).toThrow(/mix/u);

		// Cross-epoch / wrong-ACL mismatch MUST fail closed.
		const wrongAclRes = decodeBinaryAclV4(encodeBinaryAclV4(makeV3Snapshot(128, 8, false, 3)));
		expect(wrongAclRes.ok).toBe(true);
		if (!wrongAclRes.ok) return;
		expect(decodeCompactFrontiers({ acl: wrongAclRes.acl, bytes: denseBytes })).toEqual({
			ok: false,
			reason: "acl-digest-mismatch",
		});

		// Out-of-bounds ACL index in sparse mode MUST fail closed.
		const oobSparse = encodeCompactFrontiers({
			acl,
			encodingMode: "sparse",
			frontiers: [[acl.members[127].author, 10]],
		});
		// Patch deltaIndex from 127 (0x7f) to 128 (0x80, 0x01) -> OOB index 128!
		const patched = new Uint8Array(oobSparse.byteLength + 1);
		patched.set(oobSparse.subarray(0, 37), 0);
		patched[37] = 0x80;
		patched[38] = 0x01;
		patched.set(oobSparse.subarray(38), 39);
		expect(decodeCompactFrontiers({ acl, bytes: patched })).toEqual({
			ok: false,
			reason: "oob-acl-index",
		});

		// Unused high bit in dense bitmap MUST fail closed (test with 10 members -> 2 bitmap bytes, bits 10..15 unused).
		const acl10Res = decodeBinaryAclV4(encodeBinaryAclV4(makeV3Snapshot(10, 1, false, 3)));
		expect(acl10Res.ok).toBe(true);
		if (!acl10Res.ok) return;
		const dense10 = encodeCompactFrontiers({
			acl: acl10Res.acl,
			encodingMode: "dense",
			frontiers: acl10Res.acl.members.map((m, i) => [m.author, i] as const),
		});
		const oobBitmap = dense10.slice();
		oobBitmap[38] |= 0x80; // bit 15 set -> OOB for memberCount=10!
		expect(decodeCompactFrontiers({ acl: acl10Res.acl, bytes: oobBitmap })).toEqual({
			ok: false,
			reason: "oob-acl-index",
		});
	});
});

describe("Columnar Snapshot Payload v2 unit & zip-bomb suite", () => {
	it("round-trips bit-exact canonical v1 payloads, parity-matches pure vs native inflate, and rejects zip-bombs", () => {
		const acl = makeV3Snapshot(64, 5, false, 3);
		const aclV4 = decodeBinaryAclV4(encodeBinaryAclV4(acl));
		expect(aclV4.ok).toBe(true);
		if (!aclV4.ok) return;

		const blocks = Array.from({ length: 576 }, (_, i) => ({
			author: acl.members[i % 64].author,
			color: i % 8,
			epoch: 5,
			x: i % 24,
			y: Math.floor(i / 24),
		}));
		const application = {
			blocks,
			floatSample: 3.25,
			metadata: { note: "grid-state", raw: Uint8Array.of(1, 2, 3, 4), zero: -0 },
			negInt: -42,
			nullable: null,
			ok: true,
		};

		const v1PayloadBytes = encodeCanonical({
			acl,
			anchor: detHex32("anchor:5"),
			application,
			archiveIndexRoot: detHex32("archive:5"),
			blueprintDigest: detHex32("bp:grid"),
			epoch: 5,
			kind: "drp-snapshot-payload",
			objectId: "room:binary-acl-v4-unit",
			protocolMajor: 3,
			schemaVersion: 1,
		});

		const frontiers = acl.members.map((m, i) => [m.author, i + 10] as const);
		const encoded = transcodeV1SnapshotPayloadToColumnarV2(v1PayloadBytes, { frontiers });

		expect(isColumnarSnapshotV2Bytes(encoded.compressedBytes)).toBe(true);
		expect(encoded.compressedBytes.byteLength).toBeLessThan(v1PayloadBytes.byteLength / 5);

		// Independent RFC 1951 oracle parity against Node's native node:zlib (both directions):
		// 1) Node zlib inflateRawSync decodes our deterministic deflate-raw stream identically to pure-TS inflate.
		const outerHeader = inspectColumnarSnapshotV2Header(encoded.compressedBytes);
		expect(outerHeader.ok).toBe(true);
		if (!outerHeader.ok) return;
		const compressedBody = encoded.compressedBytes.subarray(outerHeader.header.headerByteLength);
		const zlibInflated = new Uint8Array(inflateRawSync(compressedBody));
		const pureInflated = inflateSnapshotRawBoundedPure(compressedBody, encoded.uncompressedBytes);
		expect(compareBytes(zlibInflated, pureInflated)).toBe(0);

		// 2) Our pure-TS inflateSnapshotRawBoundedPure decodes Node zlib dynamic-Huffman deflate streams identically.
		const zlibDeflated = new Uint8Array(deflateRawSync(zlibInflated, { level: 6 }));
		const pureFromZlib = inflateSnapshotRawBoundedPure(zlibDeflated, encoded.uncompressedBytes);
		expect(compareBytes(pureFromZlib, zlibInflated)).toBe(0);

		// 3) Zip-bomb produced by Node native zlib is strictly rejected by pure-TS bounded inflate.
		const zlibBomb = new Uint8Array(deflateRawSync(new Uint8Array(64 * 1024).fill(0x5a), { level: 9 }));
		expect(() => inflateSnapshotRawBoundedPure(zlibBomb, 1024)).toThrow(RangeError);

		const decodedNative = decodeColumnarSnapshotV2(encoded.compressedBytes, {
			expectedAclDigest: encoded.canonicalAclV3Digest,
			expectedPayloadDigest: encoded.payloadDigest,
			expectedSchemaVersion: 2,
			expectedStateDigest: encoded.applicationStateDigest,
		});
		const decodedPure = decodeColumnarSnapshotV2(encoded.compressedBytes, {
			expectedAclDigest: encoded.canonicalAclV3Digest,
			expectedPayloadDigest: encoded.payloadDigest,
			expectedSchemaVersion: 2,
			expectedStateDigest: encoded.applicationStateDigest,
			usePureInflate: true,
		});
		expect(decodedNative.ok).toBe(true);
		expect(decodedPure.ok).toBe(true);
		if (!decodedNative.ok || !decodedPure.ok) return;

		expect(compareBytes(decodedNative.snapshot.canonicalV1PayloadBytes, v1PayloadBytes)).toBe(0);
		expect(compareBytes(decodedPure.snapshot.canonicalV1PayloadBytes, v1PayloadBytes)).toBe(0);
		expect(decodedNative.snapshot.compactFrontiers?.frontiers).toEqual(frontiers);

		// Zip-bomb 1: declared uncompressedBytes exceeds maxDecompressedBytes (rejected BEFORE inflate!)
		const headerReject = inspectColumnarSnapshotV2Header(encoded.compressedBytes, encoded.uncompressedBytes - 1);
		expect(headerReject).toEqual({ ok: false, reason: "decompressed-limit-exceeded" });
		expect(
			decodeColumnarSnapshotV2(encoded.compressedBytes, {
				maxDecompressedBytes: encoded.uncompressedBytes - 1,
			})
		).toEqual({ ok: false, reason: "decompressed-limit-exceeded" });

		// Zip-bomb 2: crafted deflate stream that lies about declaredUncompressedBytes (small header, huge actual output!)
		const bombPlain = new Uint8Array(64 * 1024).fill(0x41);
		const bombDeflated = deflateSnapshotRawDeterministic(bombPlain);
		const forged = new Uint8Array(21 + bombDeflated.byteLength);
		forged.set(COLUMNAR_SNAPSHOT_V2_MAGIC, 0);
		forged[16] = 0x02;
		forged[17] = 0x01;
		forged[18] = 0x04;
		// Lie: claim 100 bytes uncompressed (0x64) while stream actually inflates to 65,536 bytes!
		forged[19] = 100;
		forged.set(bombDeflated, 20);
		expect(decodeColumnarSnapshotV2(forged, { maxDecompressedBytes: 1024, usePureInflate: true })).toEqual({
			ok: false,
			reason: "decompressed-limit-exceeded",
		});
		expect(decodeColumnarSnapshotV2(forged, { maxDecompressedBytes: 1024, usePureInflate: false })).toEqual({
			ok: false,
			reason: "decompressed-limit-exceeded",
		});

		// Inflate bounded pure (Rust miniz_oxide WASM) vs native (node:zlib) direct zip-bomb, trailing-byte,
		// multi-member, truncated-stream, and 0-import WASM checks
		expect(() => inflateSnapshotRawBoundedPure(bombDeflated, 1024)).toThrow(RangeError);
		expect(() => inflateSnapshotRawBounded(bombDeflated, 1024)).toThrow(RangeError);

		const sampleDeflated = deflateSnapshotRawDeterministic(new TextEncoder().encode("snapshot-rfc1951-check"));
		const trailing = Uint8Array.of(...sampleDeflated, 0xab);
		const multiMember = Uint8Array.of(...sampleDeflated, ...sampleDeflated);
		const truncated = sampleDeflated.subarray(0, sampleDeflated.byteLength - 1);
		expect(() => inflateSnapshotRawBoundedPure(trailing, 1024)).toThrow(/trailing data/);
		expect(() => inflateSnapshotRawBounded(trailing, 1024)).toThrow(/trailing data/);
		expect(() => inflateSnapshotRawBoundedPure(multiMember, 1024)).toThrow(/trailing data/);
		expect(() => inflateSnapshotRawBounded(multiMember, 1024)).toThrow(/trailing data/);
		expect(() => inflateSnapshotRawBoundedPure(truncated, 1024)).toThrow();
		expect(() => inflateSnapshotRawBounded(truncated, 1024)).toThrow();

		const minizBytes = Buffer.from(MINIZ_RFC1951_WASM_BASE64, "base64");
		expect(minizBytes.byteLength).toBe(MINIZ_RFC1951_WASM_BYTE_LENGTH);
		expect(WebAssembly.Module.imports(new WebAssembly.Module(minizBytes))).toEqual([]);

		// Schema version mismatch rejected fail-closed.
		expect(decodeColumnarSnapshotV2(encoded.compressedBytes, { expectedSchemaVersion: 1 })).toEqual({
			ok: false,
			reason: "schema-version-mismatch",
		});

		// Corrupted byte in compressed payload rejected by digest or decompress.
		const tampered = encoded.compressedBytes.slice();
		tampered[tampered.byteLength - 1] ^= 0xff;
		expect(decodeColumnarSnapshotV2(tampered, { expectedPayloadDigest: encoded.payloadDigest })).toEqual({
			ok: false,
			reason: "payload-digest-mismatch",
		});

		// Encode directly via encodeColumnarSnapshotV2 produces bit-identical output to transcode.
		const direct = encodeColumnarSnapshotV2({
			acl,
			anchor: detHex32("anchor:5"),
			application,
			archiveIndexRoot: detHex32("archive:5"),
			blueprintDigest: detHex32("bp:grid"),
			epoch: 5,
			frontiers,
			objectId: "room:binary-acl-v4-unit",
		});
		expect(compareBytes(direct.compressedBytes, encoded.compressedBytes)).toBe(0);

		// Codex Pass 1 regression 1: application object keys > 1,024 UTF-8 bytes round-trip bit-identically.
		const longKey = `long_key_${"k".repeat(2048)}`;
		const longKeyApp = { [longKey]: { nested: 42 } };
		const longKeyV1 = encodeCanonical({
			acl,
			anchor: detHex32("anchor:long-key"),
			application: longKeyApp,
			archiveIndexRoot: detHex32("archive:long-key"),
			blueprintDigest: detHex32("bp:long-key"),
			epoch: 5,
			kind: "drp-snapshot-payload",
			objectId: "room:binary-acl-v4-unit",
			protocolMajor: 3,
			schemaVersion: 1,
		});
		const longKeyV2 = transcodeV1SnapshotPayloadToColumnarV2(longKeyV1);
		const longKeyDecoded = decodeColumnarSnapshotV2(longKeyV2.compressedBytes, {
			expectedPayloadDigest: longKeyV2.payloadDigest,
			expectedStateDigest: longKeyV2.applicationStateDigest,
		});
		expect(longKeyDecoded.ok).toBe(true);
		if (longKeyDecoded.ok) {
			expect(compareBytes(longKeyDecoded.snapshot.canonicalV1PayloadBytes, longKeyV1)).toBe(0);
		}

		// Codex Pass 1 regression 2: incompressible payload right at maxDecompressedBytes (where DEFLATE
		// stored-block framing + outer header make compressedBytes > maxDecompressedBytes) still decodes
		// cleanly under matching maxDecompressedBytes.
		const pseudoRandom = new Uint8Array(4096);
		let x = 0x1234_5678;
		for (let i = 0; i < pseudoRandom.byteLength; i++) {
			x = (Math.imul(x, 1664525) + 1013904223) >>> 0;
			pseudoRandom[i] = (x >>> 24) & 0xff;
		}
		const incompProbe = encodeColumnarSnapshotV2({
			acl,
			anchor: detHex32("anchor:incomp"),
			application: { entropy: pseudoRandom },
			archiveIndexRoot: detHex32("archive:incomp"),
			blueprintDigest: detHex32("bp:incomp"),
			epoch: 5,
			objectId: "room:binary-acl-v4-unit",
		});
		const tightCap = incompProbe.uncompressedBytes;
		const incompEncoded = encodeColumnarSnapshotV2({
			acl,
			anchor: detHex32("anchor:incomp"),
			application: { entropy: pseudoRandom },
			archiveIndexRoot: detHex32("archive:incomp"),
			blueprintDigest: detHex32("bp:incomp"),
			epoch: 5,
			maxDecompressedBytes: tightCap,
			objectId: "room:binary-acl-v4-unit",
		});
		expect(incompEncoded.compressedBytes.byteLength).toBeGreaterThan(tightCap);
		const incompDecoded = decodeColumnarSnapshotV2(incompEncoded.compressedBytes, {
			expectedPayloadDigest: incompEncoded.payloadDigest,
			maxDecompressedBytes: tightCap,
		});
		expect(incompDecoded.ok).toBe(true);

		// Codex Pass 2 regression 1: leading BOM (U+FEFF) in strings and object keys round-trips bit-identically
		// with matching applicationStateDigest via encodeColumnarSnapshotV2 + decodeColumnarSnapshotV2.
		const bomApp = { "\uFEFFbomKey": "\uFEFFbomValue", "list": ["\uFEFFitem"] };
		const bomV2 = encodeColumnarSnapshotV2({
			acl,
			anchor: detHex32("anchor:bom"),
			application: bomApp,
			archiveIndexRoot: detHex32("archive:bom"),
			blueprintDigest: detHex32("bp:bom"),
			epoch: 5,
			objectId: "room:binary-acl-v4-unit",
		});
		const bomDecoded = decodeColumnarSnapshotV2(bomV2.compressedBytes, {
			expectedPayloadDigest: bomV2.payloadDigest,
			expectedStateDigest: bomV2.applicationStateDigest,
		});
		expect(bomDecoded.ok).toBe(true);
		if (bomDecoded.ok) {
			expect(bomDecoded.snapshot.application).toEqual(bomApp);
			expect(bomDecoded.snapshot.applicationStateDigest).toBe(bomV2.applicationStateDigest);
		}

		// Codex Pass 2 regression 2: mismatched ACL epoch or objectId fails immediately at encode time.
		expect(() =>
			encodeColumnarSnapshotV2({
				acl: makeV3Snapshot(4, 99, false, 3),
				anchor: detHex32("anchor:mismatch"),
				application: { ok: true },
				archiveIndexRoot: detHex32("archive:mismatch"),
				blueprintDigest: detHex32("bp:mismatch"),
				epoch: 5,
				objectId: "room:binary-acl-v4-unit",
			})
		).toThrow(/epoch-mismatch/u);

		// Codex Pass 2 regression 3: multibyte objectId of <= 1,024 UTF-16 code units (> 1,024 UTF-8 bytes)
		// round-trips cleanly with non-binary ACL.
		const multiByteObjectId = "α".repeat(600); // 600 chars, 1,200 UTF-8 bytes
		const multiByteV2 = encodeColumnarSnapshotV2({
			acl: { customAcl: true },
			anchor: detHex32("anchor:mb"),
			application: { ok: true },
			archiveIndexRoot: detHex32("archive:mb"),
			blueprintDigest: detHex32("bp:mb"),
			epoch: 5,
			objectId: multiByteObjectId,
		});
		const multiByteDecoded = decodeColumnarSnapshotV2(multiByteV2.compressedBytes, {
			expectedPayloadDigest: multiByteV2.payloadDigest,
		});
		expect(multiByteDecoded.ok).toBe(true);
		if (multiByteDecoded.ok) {
			expect(multiByteDecoded.snapshot.objectId).toBe(multiByteObjectId);
		}

		// Codex Pass 2 regression 4: verbose v1 payload larger than maxDecompressedBytes still transcodes
		// when the compacted v2 uncompressed representation fits within maxDecompressedBytes.
		expect(v1PayloadBytes.byteLength).toBeGreaterThan(encoded.uncompressedBytes);
		const transcodedTight = transcodeV1SnapshotPayloadToColumnarV2(v1PayloadBytes, {
			maxDecompressedBytes: encoded.uncompressedBytes + 64,
		});
		expect(
			decodeColumnarSnapshotV2(transcodedTight.compressedBytes, {
				maxDecompressedBytes: encoded.uncompressedBytes + 64,
			}).ok
		).toBe(true);

		// Codex Pass 3 regression: Map, Set, and numeric typed arrays supported by @ts-drp/canonical
		// transcode and round-trip bit-identically through columnar snapshot v2.
		const richCanonicalApp = {
			float32: new Float32Array([1.5, -2.25, 0]),
			float64: new Float64Array([Math.PI, -0.125]),
			int32: new Int32Array([-100, 0, 42, 2147483647]),
			lookup: new Map<string, unknown>([
				["alpha", 1],
				["beta", [detHex32("map-val"), true]],
			]),
			tags: new Set(["a", "b", "c"]),
		};
		const richV1 = encodeCanonical({
			acl,
			anchor: detHex32("anchor:rich"),
			application: richCanonicalApp,
			archiveIndexRoot: detHex32("archive:rich"),
			blueprintDigest: detHex32("bp:rich"),
			epoch: 5,
			kind: "drp-snapshot-payload",
			objectId: "room:binary-acl-v4-unit",
			protocolMajor: 3,
			schemaVersion: 1,
		});
		const richV2 = transcodeV1SnapshotPayloadToColumnarV2(richV1);
		const richDecoded = decodeColumnarSnapshotV2(richV2.compressedBytes, {
			expectedPayloadDigest: richV2.payloadDigest,
			expectedStateDigest: richV2.applicationStateDigest,
		});
		expect(richDecoded.ok).toBe(true);
		if (richDecoded.ok) {
			expect(compareBytes(richDecoded.snapshot.canonicalV1PayloadBytes, richV1)).toBe(0);
		}

		// Codex Pass 4 P1 regression: production snapshot closing epoch E embeds successor ACL for epoch E+1!
		const successorAcl = makeV3Snapshot(64, 6, false, 3);
		const successorAclV4 = decodeBinaryAclV4(encodeBinaryAclV4(successorAcl));
		expect(successorAclV4.ok).toBe(true);
		if (!successorAclV4.ok) return;
		const prodSettlementFrontiers = successorAcl.members.map((m, i) => [m.author, i % 6, i * 10] as const);
		const prodV1 = encodeCanonical({
			acl: successorAcl,
			anchor: detHex32("anchor:prod-ep5"),
			application: { blocks: blocks.slice(0, 16) },
			archiveIndexRoot: detHex32("archive:prod-ep5"),
			blueprintDigest: detHex32("bp:grid"),
			epoch: 5,
			kind: "drp-snapshot-payload",
			objectId: "room:binary-acl-v4-unit",
			protocolMajor: 3,
			schemaVersion: 1,
		});
		const prodV2 = transcodeV1SnapshotPayloadToColumnarV2(prodV1, { frontiers: prodSettlementFrontiers });
		const prodDecoded = decodeColumnarSnapshotV2(prodV2.compressedBytes, {
			expectedPayloadDigest: prodV2.payloadDigest,
			expectedStateDigest: prodV2.applicationStateDigest,
		});
		expect(prodDecoded.ok).toBe(true);
		if (prodDecoded.ok) {
			expect(compareBytes(prodDecoded.snapshot.canonicalV1PayloadBytes, prodV1)).toBe(0);
			expect(prodDecoded.snapshot.epoch).toBe(5);
			expect(prodDecoded.snapshot.binaryAclV4?.epoch).toBe(6);
			expect(prodDecoded.snapshot.compactFrontiers?.epoch).toBe(6);
			expect(prodDecoded.snapshot.compactFrontiers?.settlementFrontiers).toEqual(prodSettlementFrontiers);
		}

		// Codex Pass 4 P2 regression: explicit maxDecompressedBytes > 16 MiB is honored for Uint8Array values.
		const largeMax = 18 * 1024 * 1024;
		const largeBlob = new Uint8Array(16 * 1024 * 1024 + 1024);
		const largeV2 = encodeColumnarSnapshotV2({
			acl,
			anchor: detHex32("anchor:large-blob"),
			application: { blob: largeBlob },
			archiveIndexRoot: detHex32("archive:large-blob"),
			blueprintDigest: detHex32("bp:large"),
			epoch: 5,
			maxDecompressedBytes: largeMax,
			objectId: "room:binary-acl-v4-unit",
		});
		const largeDecoded = decodeColumnarSnapshotV2(largeV2.compressedBytes, {
			expectedPayloadDigest: largeV2.payloadDigest,
			expectedStateDigest: largeV2.applicationStateDigest,
			maxDecompressedBytes: largeMax,
		});
		expect(largeDecoded.ok).toBe(true);
		if (largeDecoded.ok) {
			expect((largeDecoded.snapshot.application as { blob: Uint8Array }).blob.byteLength).toBe(largeBlob.byteLength);
		}

		// Codex Pass 5 regressions:
		// 1) Unsorted non-canonical latched ACL rejected by encodeColumnarSnapshotV2 so canonicalAclV3Digest always matches.
		expect(() =>
			encodeColumnarSnapshotV2({
				acl: { ...acl, members: [...acl.members].reverse() },
				anchor: detHex32("anchor:unsorted-acl"),
				application: { ok: true },
				archiveIndexRoot: detHex32("archive:unsorted-acl"),
				blueprintDigest: detHex32("bp:unsorted"),
				epoch: 5,
				objectId: "room:binary-acl-v4-unit",
			})
		).toThrow(/canonical order/u);

		// 2) Aggregate maxItems budget charges items inside multiple Map/Set canonical fallbacks.
		const multiFallbackV2 = encodeColumnarSnapshotV2({
			acl,
			anchor: detHex32("anchor:multi-fb"),
			application: {
				s1: new Set([1, 2, 3, 4, 5]),
				s2: new Set([6, 7, 8, 9, 10]),
			},
			archiveIndexRoot: detHex32("archive:multi-fb"),
			blueprintDigest: detHex32("bp:multi-fb"),
			epoch: 5,
			objectId: "room:binary-acl-v4-unit",
		});
		expect(decodeColumnarSnapshotV2(multiFallbackV2.compressedBytes, { maxItems: 10 }).ok).toBe(false);
		expect(decodeColumnarSnapshotV2(multiFallbackV2.compressedBytes, { maxItems: 30 }).ok).toBe(true);
	});
});
