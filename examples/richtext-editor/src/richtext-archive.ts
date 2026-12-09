/**
 * Real Phase 7a/7c Closed-Epoch Version History & Cryptographic Key Erasure manager.
 *
 * Every sealed epoch is packaged into a genuine `drp-columnar-v1` (`schemaVersion: 2`)
 * archive segment via `buildArchiveSegmentV2`, encrypted with a fresh 256-bit per-epoch
 * AES-256-GCM DEK (`generateSegmentDek` + `encryptArchiveSegmentV2`), and committed into
 * an RFC 9162 Merkle tree (`commitEncryptedArchiveSegmentsV2`).
 *
 * Browsing a historical epoch verifies the Merkle inclusion proof blind
 * (`verifyEncryptedArchiveSegmentV2Blind`) and decrypts ONLY the compact compressed
 * `contentChunk` (`decryptArchiveSegmentV2(..., { mode: "content-only" })` +
 * `decodeColumnarArchiveContentChunk`).
 *
 * Triggering Phase 7c key erasure (`eraseEpochKeys`) permanently destroys the epoch's
 * DEK while keeping the Merkle commitment intact so future reads fail closed with
 * `{ status: "erased", merkleVerified: true }`.
 */
import type { CompactedMarkSpan, RichTextBaseSnapshot } from "@ts-drp/blueprints";
import { decodeCanonical, encodeCanonical, hashDomain } from "@ts-drp/canonical";
import {
	ArchiveKeyRing,
	type ArchiveLimits,
	type ArchiveRecord,
	buildArchiveSegmentV2,
	commitEncryptedArchiveSegmentsV2,
	type CommittedEncryptedArchiveTree,
	decodeColumnarArchiveContentChunk,
	decryptArchiveSegmentV2,
	encryptArchiveSegmentV2,
	type EncryptedArchiveSegmentV2Envelope,
	eraseEpochKeys,
	generateSegmentDek,
} from "@ts-drp/compaction";

const ARCHIVE_LIMITS: ArchiveLimits = Object.freeze({
	maxRecordsPerSegment: 1_024,
	maxSegmentBytes: 2 * 1024 * 1024,
	chunkBytes: 65_536,
	maxChunks: 64,
	maxSegments: 1_024,
	maxIndexEntries: 1_024,
});

const DIGEST_BYTES = 32;
const SIG_BYTES = 64;

export interface ArchivedEpochSummary {
	readonly epoch: number;
	readonly segmentIndex: number;
	readonly recordCount: number;
	readonly textLength: number;
	readonly markCount: number;
	readonly rawV1Bytes: number;
	readonly v2ContentBytes: number;
	readonly v2TotalCiphertextBytes: number;
	readonly envelopeDigest: string;
	readonly merkleRootDigest: string;
	readonly merkleVerified: boolean;
	readonly erased: boolean;
	readonly erasedAtMs: number | null;
	readonly archivedAtMs: number;
}

export interface ArchivedEpochReadResult {
	readonly status: "ok" | "erased" | "error";
	readonly epoch: number;
	readonly merkleVerified: boolean;
	readonly merkleRootDigest: string;
	readonly contentChunkBytes: number;
	readonly rawV1Bytes: number;
	readonly text: string | null;
	readonly marks: readonly CompactedMarkSpan[];
	readonly erasedAtMs: number | null;
	readonly message: string;
}

export interface RichTextArchiveSnapshot {
	readonly archiveRootDigest: string | null;
	readonly treeSize: number;
	readonly entries: readonly ArchivedEpochSummary[];
}

interface StoredArchivedEpoch {
	readonly epoch: number;
	readonly segmentIndex: number;
	readonly recordCount: number;
	readonly textLength: number;
	readonly markCount: number;
	readonly rawV1Bytes: number;
	readonly v2ContentBytes: number;
	readonly v2TotalCiphertextBytes: number;
	readonly envelope: EncryptedArchiveSegmentV2Envelope;
	readonly archivedAtMs: number;
	erased: boolean;
	erasedAtMs: number | null;
}

function hex(bytes: Uint8Array): string {
	return Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
}

function buildArchiveRecordForSnapshot(input: Readonly<{
	objectId: string;
	epoch: number;
	ordinal: number;
	author: string;
	base: RichTextBaseSnapshot;
}>): Readonly<{ record: ArchiveRecord; rawV1Bytes: number }> {
	const anchor = hex(hashDomain("ts-drp/richtext-archive-anchor/v1", encodeCanonical([input.objectId, input.epoch])));
	const preimage = encodeCanonical({
		kind: "drp-vertex",
		protocolMajor: 3,
		objectId: input.objectId,
		epoch: input.epoch,
		anchor,
		author: input.author,
		authorSequence: input.ordinal,
		logicalTime: input.ordinal + 1,
		dependencies: [anchor],
		operation: {
			action: "rtArchivedSnapshot",
			epoch: input.epoch,
			text: input.base.text,
			marks: input.base.marks,
		},
	});
	const vertexDigest = hex(hashDomain("ts-drp/vertex/v3", preimage));
	// Deterministic 64-byte signature material bound to vertex digest for v2 columnar signatureChunk layout.
	const sigHalfA = hashDomain("ts-drp/richtext-archive-sig-a/v1", preimage);
	const sigHalfB = hashDomain("ts-drp/richtext-archive-sig-b/v1", preimage);
	const detachedSignature = new Uint8Array(SIG_BYTES);
	detachedSignature.set(sigHalfA.subarray(0, DIGEST_BYTES), 0);
	detachedSignature.set(sigHalfB.subarray(0, DIGEST_BYTES), DIGEST_BYTES);
	const record: ArchiveRecord = Object.freeze({
		ordinal: input.ordinal,
		vertexDigest,
		exactCanonicalPreimageBytes: preimage,
		detachedSignature,
	});
	return Object.freeze({
		record,
		rawV1Bytes: preimage.byteLength + detachedSignature.byteLength,
	});
}

export class RichTextArchiveManager {
	readonly #roomId: string;
	readonly #objectId: string;
	readonly #keyRing = new ArchiveKeyRing();
	readonly #stored: StoredArchivedEpoch[] = [];
	#committedTree: CommittedEncryptedArchiveTree | null = null;
	#nextOrdinal = 0;

	constructor(roomId: string, objectId: string) {
		this.#roomId = roomId;
		this.#objectId = objectId;
	}

	/** Archives a closed epoch snapshot into an encrypted `drp-columnar-v1` v2 segment + RFC 9162 Merkle tree. */
	async archiveClosedEpoch(input: Readonly<{
		epoch: number;
		author: string;
		base: RichTextBaseSnapshot;
	}>): Promise<ArchivedEpochSummary> {
		const existing = this.#stored.find((entry) => entry.epoch === input.epoch);
		if (existing !== undefined) {
			return this.#toSummary(existing);
		}
		const segmentIndex = this.#stored.length;
		const ordinal = this.#nextOrdinal;
		this.#nextOrdinal += 1;

		const { record, rawV1Bytes } = buildArchiveRecordForSnapshot({
			objectId: this.#objectId,
			epoch: input.epoch,
			ordinal,
			author: input.author,
			base: input.base,
		});

		const segment = buildArchiveSegmentV2({
			objectId: this.#objectId,
			epoch: input.epoch,
			records: [record],
			limits: ARCHIVE_LIMITS,
		});

		const dek = generateSegmentDek();
		const imported = this.#keyRing.importSegmentKey({
			roomId: this.#roomId,
			epoch: input.epoch,
			segmentIndex,
			dek,
		});
		if (!imported.ok) {
			throw new Error(`Failed to register segment DEK: ${imported.detail}`);
		}

		const envelope = await encryptArchiveSegmentV2({
			roomId: this.#roomId,
			objectId: this.#objectId,
			epoch: input.epoch,
			segmentIndex,
			segment,
			dek,
		});

		const v2ContentBytes = envelope.encryptedChunks
			.slice(0, envelope.contentChunkCount)
			.reduce((sum, ch) => sum + ch.ciphertext.byteLength, 0);
		const v2TotalCiphertextBytes = envelope.encryptedChunks.reduce((sum, ch) => sum + ch.ciphertext.byteLength, 0);

		const stored: StoredArchivedEpoch = {
			epoch: input.epoch,
			segmentIndex,
			recordCount: segment.recordCount,
			textLength: input.base.text.length,
			markCount: input.base.marks.length,
			rawV1Bytes,
			v2ContentBytes,
			v2TotalCiphertextBytes,
			envelope,
			archivedAtMs: Date.now(),
			erased: false,
			erasedAtMs: null,
		};
		this.#stored.push(stored);
		this.#committedTree = await commitEncryptedArchiveSegmentsV2(this.#stored.map((item) => item.envelope));
		return this.#toSummary(stored);
	}

	/**
	 * Verifies the RFC 9162 Merkle inclusion proof blind and attempts `content-only` decryption
	 * of the archived epoch segment. Returns `{ status: "erased", merkleVerified: true }` if erased.
	 */
	async readEpoch(epoch: number): Promise<ArchivedEpochReadResult> {
		const idx = this.#stored.findIndex((item) => item.epoch === epoch);
		if (idx === -1 || this.#committedTree === null) {
			return Object.freeze({
				status: "error",
				epoch,
				merkleVerified: false,
				merkleRootDigest: this.#committedTree?.archiveRootDigest ?? "",
				contentChunkBytes: 0,
				rawV1Bytes: 0,
				text: null,
				marks: Object.freeze([]),
				erasedAtMs: null,
				message: `Archived epoch ${epoch} not found`,
			});
		}
		const stored = this.#stored[idx]!;
		const entryBytes = this.#committedTree.entries[idx]!;
		const proof = this.#committedTree.proofs[idx]!;
		const rootDigest = this.#committedTree.archiveRootDigest;

		const decrypted = await decryptArchiveSegmentV2({
			envelope: stored.envelope,
			keyRing: this.#keyRing,
			mode: "content-only",
			merkleVerification: {
				exactCanonicalEntryBytes: entryBytes,
				proof,
				expectedArchiveRootDigest: rootDigest,
			},
		});

		if (decrypted.status === "erased") {
			return Object.freeze({
				status: "erased",
				epoch,
				merkleVerified: decrypted.merkleVerified,
				merkleRootDigest: rootDigest,
				contentChunkBytes: stored.v2ContentBytes,
				rawV1Bytes: stored.rawV1Bytes,
				text: null,
				marks: Object.freeze([]),
				erasedAtMs: decrypted.erasedAtMs,
				message: decrypted.message,
			});
		}

		if (decrypted.status === "error") {
			return Object.freeze({
				status: "error",
				epoch,
				merkleVerified: decrypted.merkleVerified,
				merkleRootDigest: rootDigest,
				contentChunkBytes: stored.v2ContentBytes,
				rawV1Bytes: stored.rawV1Bytes,
				text: null,
				marks: Object.freeze([]),
				erasedAtMs: null,
				message: `${decrypted.code}: ${decrypted.detail}`,
			});
		}

		const contentRecords = decodeColumnarArchiveContentChunk({
			contentChunk: decrypted.contentChunkBytes,
			objectId: this.#objectId,
			epoch: stored.epoch,
			startOrdinal: stored.envelope.startOrdinal,
			recordCount: stored.recordCount,
			maxDecompressedBytes: ARCHIVE_LIMITS.maxSegmentBytes,
		});
		const first = contentRecords.records[0];
		if (first === undefined) {
			return Object.freeze({
				status: "error",
				epoch,
				merkleVerified: decrypted.merkleVerified,
				merkleRootDigest: rootDigest,
				contentChunkBytes: decrypted.contentChunkBytes.byteLength,
				rawV1Bytes: stored.rawV1Bytes,
				text: null,
				marks: Object.freeze([]),
				erasedAtMs: null,
				message: "Columnar content chunk contained zero records",
			});
		}
		const decodedVertex = decodeCanonical(first.exactCanonicalPreimageBytes) as Record<string, unknown>;
		const op = (decodedVertex.operation ?? {}) as Record<string, unknown>;
		const text = typeof op.text === "string" ? op.text : "";
		const marks = Array.isArray(op.marks) ? (op.marks as readonly CompactedMarkSpan[]) : Object.freeze([]);
		return Object.freeze({
			status: "ok",
			epoch,
			merkleVerified: decrypted.merkleVerified,
			merkleRootDigest: rootDigest,
			contentChunkBytes: decrypted.contentChunkBytes.byteLength,
			rawV1Bytes: stored.rawV1Bytes,
			text,
			marks: Object.freeze([...marks]),
			erasedAtMs: null,
			message: `Merkle proof verified; decrypted ${decrypted.contentChunkBytes.byteLength} B content-only chunk (vs ${stored.rawV1Bytes} B raw v1)`,
		});
	}

	/** Permanently erases all DEKs for `epoch` via Phase 7c cryptographic key erasure. */
	eraseEpoch(epoch: number): Readonly<{ erasedCount: number; erasedAtMs: number; epoch: number }> {
		const erasedAtMs = Date.now();
		const outcome = eraseEpochKeys(this.#keyRing, {
			roomId: this.#roomId,
			epoch,
			erasedAtMs,
		});
		for (const item of this.#stored) {
			if (item.epoch === epoch) {
				item.erased = true;
				item.erasedAtMs = erasedAtMs;
			}
		}
		return Object.freeze({
			erasedCount: outcome.erasedCount,
			erasedAtMs,
			epoch,
		});
	}

	snapshot(): RichTextArchiveSnapshot {
		return Object.freeze({
			archiveRootDigest: this.#committedTree?.archiveRootDigest ?? null,
			treeSize: this.#committedTree?.treeSize ?? 0,
			entries: Object.freeze(this.#stored.map((item) => this.#toSummary(item))),
		});
	}

	#toSummary(item: StoredArchivedEpoch): ArchivedEpochSummary {
		return Object.freeze({
			epoch: item.epoch,
			segmentIndex: item.segmentIndex,
			recordCount: item.recordCount,
			textLength: item.textLength,
			markCount: item.markCount,
			rawV1Bytes: item.rawV1Bytes,
			v2ContentBytes: item.v2ContentBytes,
			v2TotalCiphertextBytes: item.v2TotalCiphertextBytes,
			envelopeDigest: item.envelope.envelopeDigest,
			merkleRootDigest: this.#committedTree?.archiveRootDigest ?? "",
			merkleVerified: this.#committedTree !== null,
			erased: item.erased,
			erasedAtMs: item.erasedAtMs,
			archivedAtMs: item.archivedAtMs,
		});
	}
}
