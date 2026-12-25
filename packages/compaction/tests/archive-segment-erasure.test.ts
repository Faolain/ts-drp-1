import { webcrypto } from "node:crypto";
import { describe, expect, it } from "vitest";

import {
	ArchiveKeyRing,
	type ArchiveMirrorLocalStore,
	type ArchiveMirrorRemotePeer,
	ArchiveMirrorRepairController,
	type ArchiveSegmentBlob,
	buildArchiveSegmentAad,
	commitEncryptedArchiveSegments,
	decryptArchiveSegment,
	deriveSegmentDekFromMaster,
	encryptArchiveSegment,
	eraseBeforeEpoch,
	eraseEpochKeys,
	eraseSegmentKey,
	generateArchiveMirrorKeyPair,
	generateSegmentDek,
	signArchiveAvailabilityReceipt,
	unwrapSegmentDek,
	verifyEncryptedArchiveSegmentBlind,
	wrapSegmentDek,
} from "../src/index.js";

const ROOM_ID = "room:phase7c-segment-erasure";
const enc = new TextEncoder();
const dec = new TextDecoder();

describe("Phase 7c per-segment AEAD encryption, blind Merkle verification & cryptographic key erasure", () => {
	it("reads back the key ring of a room with many closed epochs", () => {
		const keyRing = new ArchiveKeyRing();
		const dek = generateSegmentDek();
		for (let epoch = 0; epoch < 20_000; epoch++)
			keyRing.importSegmentKey({ roomId: ROOM_ID, epoch, segmentIndex: epoch, dek });
		expect(ArchiveKeyRing.deserialize(keyRing.serialize()).activeKeyCount).toBe(20_000);
	});

	it("encrypts and decrypts segments via WebCrypto AES-256-GCM with HKDF & CSPRNG DEKs and DEK wrapping", async () => {
		const masterKey = generateSegmentDek();
		const salt = enc.encode("room-epoch-salt-v1");
		const dek0 = await deriveSegmentDekFromMaster({
			masterKey,
			salt,
			roomId: ROOM_ID,
			epoch: 0,
			segmentIndex: 0,
		});
		const dek0Repeat = await deriveSegmentDekFromMaster({
			masterKey,
			salt,
			roomId: ROOM_ID,
			epoch: 0,
			segmentIndex: 0,
		});
		const dek1 = await deriveSegmentDekFromMaster({
			masterKey,
			salt,
			roomId: ROOM_ID,
			epoch: 0,
			segmentIndex: 1,
		});
		expect(dek0).toEqual(dek0Repeat);
		expect(dek0).not.toEqual(dek1);

		// Wrap/unwrap DEK under KEK with AAD binding
		const kek = generateSegmentDek();
		const wrapped = await wrapSegmentDek({ kek, dek: dek0, roomId: ROOM_ID, epoch: 0, segmentIndex: 0 });
		const unwrapped = await unwrapSegmentDek({ kek, wrapped });
		expect(unwrapped).toEqual(dek0);

		// Tampering wrapped DEK roomId fails AAD verification
		await expect(unwrapSegmentDek({ kek, wrapped: { ...wrapped, roomId: "room:wrong" } })).rejects.toThrow();

		const plaintext = enc.encode(JSON.stringify({ messages: ["alpha", "beta", "gamma"] }));
		const envelope = await encryptArchiveSegment({
			roomId: ROOM_ID,
			epoch: 0,
			segmentIndex: 0,
			plaintextBytes: plaintext,
			dek: dek0,
		});
		const committed = await commitEncryptedArchiveSegments([envelope]);

		const keyRing = new ArchiveKeyRing();
		expect(keyRing.importSegmentKey({ roomId: ROOM_ID, epoch: 0, segmentIndex: 0, dek: dek0 })).toEqual({ ok: true });

		const decrypted = await decryptArchiveSegment({
			envelope,
			keyRing,
			merkleVerification: {
				exactCanonicalEntryBytes: committed.entries[0],
				proof: committed.proofs[0],
				expectedArchiveRootDigest: committed.archiveRootDigest,
			},
		});
		expect(decrypted.status).toBe("ok");
		if (decrypted.status === "ok") {
			expect(decrypted.merkleVerified).toBe(true);
			expect(dec.decode(decrypted.plaintextBytes)).toBe(dec.decode(plaintext));
		}

		// Direct parity check with Node crypto.webcrypto.subtle using exact AAD
		const aad = buildArchiveSegmentAad({ roomId: ROOM_ID, epoch: 0, segmentIndex: 0, schemaVersion: 1 });
		const nodeKey = await webcrypto.subtle.importKey("raw", dek0, { name: "AES-GCM" }, false, ["decrypt"]);
		const nodePlain = new Uint8Array(
			await webcrypto.subtle.decrypt(
				{ name: "AES-GCM", iv: envelope.iv, additionalData: aad },
				nodeKey,
				envelope.ciphertext
			)
		);
		expect(nodePlain).toEqual(plaintext);
	});

	it("rejects AAD tampering, ciphertext bit-flips, and wrong Merkle roots fail-closed", async () => {
		const dek = generateSegmentDek();
		const keyRing = new ArchiveKeyRing();
		keyRing.importSegmentKey({ roomId: ROOM_ID, epoch: 1, segmentIndex: 2, dek });
		keyRing.importSegmentKey({ roomId: ROOM_ID, epoch: 1, segmentIndex: 3, dek });

		const env = await encryptArchiveSegment({
			roomId: ROOM_ID,
			epoch: 1,
			segmentIndex: 2,
			plaintextBytes: enc.encode("secret-payload"),
			dek,
		});
		const committed = await commitEncryptedArchiveSegments([env]);

		// Tampered ciphertext fails blind Merkle verification
		const tamperedCt = new Uint8Array(env.ciphertext);
		tamperedCt[0] = (tamperedCt[0] ?? 0) ^ 0x80;
		expect(
			verifyEncryptedArchiveSegmentBlind({
				envelope: { ...env, ciphertext: tamperedCt },
				exactCanonicalEntryBytes: committed.entries[0],
				proof: committed.proofs[0],
				expectedArchiveRootDigest: committed.archiveRootDigest,
			})
		).toBe(false);

		const badMerkleRes = await decryptArchiveSegment({
			envelope: { ...env, ciphertext: tamperedCt },
			keyRing,
			merkleVerification: {
				exactCanonicalEntryBytes: committed.entries[0],
				proof: committed.proofs[0],
				expectedArchiveRootDigest: committed.archiveRootDigest,
			},
		});
		expect(badMerkleRes).toMatchObject({ status: "error", code: "MERKLE_VERIFICATION_FAILED", merkleVerified: false });

		// Even without Merkle verification, tampered AAD (segmentIndex changed) or tampered ciphertext fails AES-GCM auth
		const wrongSegRes = await decryptArchiveSegment({
			envelope: { ...env, segmentIndex: 3 },
			keyRing,
		});
		expect(wrongSegRes.status).toBe("error");
		if (wrongSegRes.status === "error") {
			expect(["ENVELOPE_INVALID", "DECRYPT_AUTH_FAILED"]).toContain(wrongSegRes.code);
		}
	});

	it("preserves blind Merkle archiveRoot integrity after single-segment, epoch, and before-epoch key erasure while keeping sibling segments readable", async () => {
		const keyRing = new ArchiveKeyRing();
		const specs = [
			{ epoch: 0, segmentIndex: 0, text: "epoch-0-seg-0" },
			{ epoch: 0, segmentIndex: 1, text: "epoch-0-seg-1" },
			{ epoch: 1, segmentIndex: 0, text: "epoch-1-seg-0" },
			{ epoch: 2, segmentIndex: 0, text: "epoch-2-seg-0" },
		] as const;

		const deks: Uint8Array[] = [];
		const envelopes = [];
		for (const s of specs) {
			const dek = generateSegmentDek();
			deks.push(dek);
			keyRing.importSegmentKey({ roomId: ROOM_ID, epoch: s.epoch, segmentIndex: s.segmentIndex, dek });
			envelopes.push(
				await encryptArchiveSegment({
					roomId: ROOM_ID,
					epoch: s.epoch,
					segmentIndex: s.segmentIndex,
					plaintextBytes: enc.encode(s.text),
					dek,
				})
			);
		}

		const committed = await commitEncryptedArchiveSegments(envelopes);
		const pinnedRoot = committed.archiveRootDigest;

		// Step 1: Erase ONLY (epoch=0, seg=0)
		const erase1 = eraseSegmentKey(keyRing, {
			roomId: ROOM_ID,
			epoch: 0,
			segmentIndex: 0,
			erasedAtMs: 1_700_010_000_000,
		});
		expect(erase1.erasedCount).toBe(1);
		expect(keyRing.activeKeyCount).toBe(3);

		// Blind mirror Merkle verification STILL PASSES for ALL 4 segments (including erased seg 0) with ZERO keys!
		for (let i = 0; i < envelopes.length; i++) {
			expect(
				verifyEncryptedArchiveSegmentBlind({
					envelope: envelopes[i],
					exactCanonicalEntryBytes: committed.entries[i],
					proof: committed.proofs[i],
					expectedArchiveRootDigest: pinnedRoot,
				})
			).toBe(true);
		}

		// Erased segment returns clean tombstone UX with merkleVerified: true
		const erasedRead = await decryptArchiveSegment({
			envelope: envelopes[0],
			keyRing,
			merkleVerification: {
				exactCanonicalEntryBytes: committed.entries[0],
				proof: committed.proofs[0],
				expectedArchiveRootDigest: pinnedRoot,
			},
		});
		expect(erasedRead).toEqual({
			status: "erased",
			roomId: ROOM_ID,
			epoch: 0,
			segmentIndex: 0,
			erasedAtMs: 1_700_010_000_000,
			merkleVerified: true,
			message: "Historical segment erased (integrity verified)",
		});

		// Sibling (epoch=0, seg=1) remains 100% readable!
		const siblingRead = await decryptArchiveSegment({
			envelope: envelopes[1],
			keyRing,
			merkleVerification: {
				exactCanonicalEntryBytes: committed.entries[1],
				proof: committed.proofs[1],
				expectedArchiveRootDigest: pinnedRoot,
			},
		});
		expect(siblingRead.status).toBe("ok");
		if (siblingRead.status === "ok") {
			expect(dec.decode(siblingRead.plaintextBytes)).toBe("epoch-0-seg-1");
			expect(siblingRead.merkleVerified).toBe(true);
		}

		// Monotonic non-resurrection: re-importing original DEK for erased segment is refused!
		const resurrectAttempt = keyRing.importSegmentKey({
			roomId: ROOM_ID,
			epoch: 0,
			segmentIndex: 0,
			dek: deks[0],
		});
		expect(resurrectAttempt).toMatchObject({ ok: false, code: "KEY_ERASED_MONOTONIC" });

		// Step 2: Erase epoch 1 (`eraseEpochKeys`), then erase all epochs < 2 (`eraseBeforeEpoch`)
		const eraseEp1 = eraseEpochKeys(keyRing, { roomId: ROOM_ID, epoch: 1, erasedAtMs: 1_700_010_005_000 });
		expect(eraseEp1.erasedCount).toBe(1);
		const eraseBefore2 = eraseBeforeEpoch(keyRing, { roomId: ROOM_ID, beforeEpoch: 2, erasedAtMs: 1_700_010_010_000 });
		expect(eraseBefore2.erasedCount).toBe(1); // remaining epoch-0 seg-1 zeroized
		expect(keyRing.activeKeyCount).toBe(1);

		// Epoch 0 & 1 segments are all erased (tombstones + merkleVerified: true), while epoch 2 remains readable!
		for (const idx of [0, 1, 2]) {
			const res = await decryptArchiveSegment({
				envelope: envelopes[idx],
				keyRing,
				merkleVerification: {
					exactCanonicalEntryBytes: committed.entries[idx],
					proof: committed.proofs[idx],
					expectedArchiveRootDigest: pinnedRoot,
				},
			});
			expect(res.status).toBe("erased");
			if (res.status === "erased") expect(res.merkleVerified).toBe(true);
		}
		const ep2Read = await decryptArchiveSegment({
			envelope: envelopes[3],
			keyRing,
			merkleVerification: {
				exactCanonicalEntryBytes: committed.entries[3],
				proof: committed.proofs[3],
				expectedArchiveRootDigest: pinnedRoot,
			},
		});
		expect(ep2Read.status).toBe("ok");
		if (ep2Read.status === "ok") {
			expect(dec.decode(ep2Read.plaintextBytes)).toBe("epoch-2-seg-0");
		}

		// Re-importing ANY key with epoch < 2 (even never-seen segmentIndex 99) is monotonically refused!
		expect(
			keyRing.importSegmentKey({ roomId: ROOM_ID, epoch: 0, segmentIndex: 99, dek: generateSegmentDek() })
		).toMatchObject({ ok: false, code: "KEY_ERASED_MONOTONIC" });

		// Key-ring export/serialize/deserialize preserves active keys & monotonic erasure tombstones across restart!
		const serialized = keyRing.serialize();
		const restored = ArchiveKeyRing.deserialize(serialized);
		expect(restored.activeKeyCount).toBe(1);
		expect(restored.importSegmentKey({ roomId: ROOM_ID, epoch: 0, segmentIndex: 0, dek: deks[0] })).toMatchObject({
			ok: false,
			code: "KEY_ERASED_MONOTONIC",
		});
		const ep2AfterRestore = await decryptArchiveSegment({
			envelope: envelopes[3],
			keyRing: restored,
			merkleVerification: {
				exactCanonicalEntryBytes: committed.entries[3],
				proof: committed.proofs[3],
				expectedArchiveRootDigest: pinnedRoot,
			},
		});
		expect(ep2AfterRestore.status).toBe("ok");
		if (ep2AfterRestore.status === "ok") {
			expect(dec.decode(ep2AfterRestore.plaintextBytes)).toBe("epoch-2-seg-0");
		}
	});

	it("composes Phase 7b blind mirror repair with Phase 7c encrypted segments without mirrors holding plaintext keys", async () => {
		const dek0 = generateSegmentDek();
		const dek1 = generateSegmentDek();
		const env0 = await encryptArchiveSegment({
			roomId: ROOM_ID,
			epoch: 0,
			segmentIndex: 0,
			plaintextBytes: enc.encode("blind-mirror-seg-0"),
			dek: dek0,
		});
		const env1 = await encryptArchiveSegment({
			roomId: ROOM_ID,
			epoch: 1,
			segmentIndex: 0,
			plaintextBytes: enc.encode("blind-mirror-seg-1"),
			dek: dek1,
		});
		const committed = await commitEncryptedArchiveSegments([env0, env1]);
		const envelopes = [env0, env1] as const;

		const blobs: ArchiveSegmentBlob[] = envelopes.map((env, leafIndex) => ({
			leafIndex,
			segmentDigest: env.envelopeDigest,
			exactCanonicalEntryBytes: committed.entries[leafIndex],
			proof: committed.proofs[leafIndex],
			exactCanonicalDescriptorBytes: env.exactCanonicalEnvelopeBytes,
			chunks: new Map([[env.ciphertextDigest, env.ciphertext]]),
			byteLength: env.exactCanonicalEnvelopeBytes.byteLength + committed.entries[leafIndex].byteLength,
		}));

		const localMap = new Map<number, ArchiveSegmentBlob>([[0, blobs[0]]]); // leaf 1 missing locally
		const localStore: ArchiveMirrorLocalStore = {
			getSegment(leafIndex) {
				return Promise.resolve(localMap.get(leafIndex));
			},
			putSegmentAtomic(seg) {
				localMap.set(seg.leafIndex, seg);
				return Promise.resolve();
			},
			totalPinnedBytes() {
				let sum = 0;
				for (const s of localMap.values()) sum += s.byteLength;
				return Promise.resolve(sum);
			},
		};

		const mirrorKey = await generateArchiveMirrorKeyPair();
		const nowMs = 1_700_020_000_000;
		const receipt = await signArchiveAvailabilityReceipt({
			payload: {
				version: 1,
				kind: "drp-archive-availability-receipt",
				roomId: ROOM_ID,
				archiveRootDigest: committed.archiveRootDigest,
				fromEpoch: 0,
				toEpoch: 1,
				segmentCount: 2,
				totalBytes: blobs[0].byteLength + blobs[1].byteLength,
				mirrorPeerId: "blind-mirror-1",
				issuedAtMs: nowMs - 100,
				expiresAtMs: nowMs + 30_000,
			},
			privateKey: mirrorKey.privateKeySeed,
			publicKey: mirrorKey.publicKey,
		});

		const mirror: ArchiveMirrorRemotePeer = {
			mirrorPeerId: "blind-mirror-1",
			publicKey: mirrorKey.publicKey,
			probeManifest() {
				return Promise.resolve({ availableLeafIndices: [0, 1], receipt });
			},
			fetchSegment({ leafIndex }) {
				return Promise.resolve(blobs[leafIndex]);
			},
		};

		const controller = new ArchiveMirrorRepairController({
			minReplicas: 1,
			targetReplicas: 2,
			receiptTtlMs: 60_000,
			maxRepairConcurrency: 2,
			maxRepairBytesPerPass: 1024 * 1024,
			maxPinBudgetBytes: 1024 * 1024,
		});

		const repair = await controller.runRepairPass({
			roomId: ROOM_ID,
			archiveRootDigest: committed.archiveRootDigest,
			archiveIndexSize: 2,
			fromEpoch: 0,
			toEpoch: 1,
			limits: {
				maxSegmentBytes: 8192,
				maxRecordsPerSegment: 4,
				chunkBytes: 1024,
				maxChunks: 8,
				maxSegments: 8,
			},
			localStore,
			mirrors: [mirror],
			nowMs,
			verifySegmentBlob: ({ leafIndex, blob, archiveRootDigest }) => {
				const env = envelopes[leafIndex];
				if (env === undefined) return false;
				return verifyEncryptedArchiveSegmentBlind({
					envelope: env,
					exactCanonicalEntryBytes: blob.exactCanonicalEntryBytes,
					proof: blob.proof,
					expectedArchiveRootDigest: archiveRootDigest,
				});
			},
		});

		expect(repair.repairedLeaves).toEqual([1]);
		expect(repair.failedLeaves).toEqual([]);
		expect(localMap.has(1)).toBe(true);
	});
});
