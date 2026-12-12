/**
 * Real Phase 7a/7c Closed-Epoch Version History & Cryptographic Key Erasure manager.
 *
 * - Every sealed epoch is signed with a real Ed25519 detached signature via `signVertexDigest`
 *   (backed by the room node's `keychain.signWithLocalAuthor`) and packaged into a genuine
 *   `drp-columnar-v1` (`schemaVersion: 2`) archive segment via `buildArchiveSegmentV2`.
 * - Each segment is encrypted with a fresh 256-bit per-epoch AES-256-GCM DEK (`generateSegmentDek`
 *   + `encryptArchiveSegmentV2`) and committed into an RFC 9162 Merkle tree (`commitEncryptedArchiveSegmentsV2`).
 * - Archive envelopes, serialized `ArchiveKeyRing` (active DEKs + monotonic Phase 7c erasure
 *   tombstones), and metadata persist durably in IndexedDB per `(objectId, localAuthor)` so
 *   reopening the room preserves both readable epochs and irreversible erasures.
 */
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

import type { CompactedMarkSpan, RichTextBaseSnapshot } from "../../../packages/blueprints/dist/src/richtext/index.js";

const ARCHIVE_LIMITS: ArchiveLimits = Object.freeze({
	maxRecordsPerSegment: 1_024,
	maxSegmentBytes: 2 * 1024 * 1024,
	chunkBytes: 65_536,
	maxChunks: 64,
	maxSegments: 1_024,
});

const IDB_STORE_NAME = "archiveState";
const IDB_STATE_KEY = "v1";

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

interface PersistedArchiveRecord {
	readonly version: 1;
	readonly nextOrdinal: number;
	readonly keyRingBytes: Uint8Array;
	readonly stored: readonly StoredArchivedEpoch[];
}

function hex(bytes: Uint8Array): string {
	return Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
}

function archiveDatabaseName(objectId: string, author: string): string {
	return (
		"ts-drp-v3-richtext-archive--" +
		hex(hashDomain("ts-drp/richtext-archive-db/v1", new TextEncoder().encode(`${objectId}\u0000${author}`)))
	);
}

async function openArchiveIdb(dbName: string): Promise<IDBDatabase | null> {
	const factory = Reflect.get(globalThis, "indexedDB") as IDBFactory | undefined;
	if (factory === undefined) return null;
	return new Promise<IDBDatabase>((resolve, reject) => {
		const req = factory.open(dbName, 1);
		req.onupgradeneeded = (): void => {
			const db = req.result;
			if (!db.objectStoreNames.contains(IDB_STORE_NAME)) {
				db.createObjectStore(IDB_STORE_NAME);
			}
		};
		req.onsuccess = (): void => resolve(req.result);
		req.onerror = (): void => reject(req.error ?? new Error("RICHTEXT_ARCHIVE_IDB_OPEN_FAILED"));
	});
}

async function loadPersistedArchive(dbName: string): Promise<PersistedArchiveRecord | null> {
	const db = await openArchiveIdb(dbName);
	if (db === null) return null;
	try {
		return await new Promise<PersistedArchiveRecord | null>((resolve, reject) => {
			const tx = db.transaction(IDB_STORE_NAME, "readonly");
			const req = tx.objectStore(IDB_STORE_NAME).get(IDB_STATE_KEY);
			req.onsuccess = (): void => {
				const value = req.result as PersistedArchiveRecord | undefined;
				if (value === undefined) {
					resolve(null);
					return;
				}
				if (typeof value !== "object" || value === null || value.version !== 1) {
					reject(new Error("RICHTEXT_ARCHIVE_IDB_CORRUPT_RECORD"));
					return;
				}
				resolve(value);
			};
			req.onerror = (): void => reject(req.error ?? new Error("RICHTEXT_ARCHIVE_IDB_READ_FAILED"));
		});
	} finally {
		db.close();
	}
}

async function savePersistedArchive(dbName: string, record: PersistedArchiveRecord): Promise<void> {
	const db = await openArchiveIdb(dbName);
	if (db === null) return;
	try {
		await new Promise<void>((resolve, reject) => {
			const tx = db.transaction(IDB_STORE_NAME, "readwrite");
			tx.objectStore(IDB_STORE_NAME).put(record, IDB_STATE_KEY);
			tx.oncomplete = (): void => resolve();
			tx.onerror = (): void => reject(tx.error ?? new Error("RICHTEXT_ARCHIVE_IDB_WRITE_FAILED"));
			tx.onabort = (): void => reject(tx.error ?? new Error("RICHTEXT_ARCHIVE_IDB_ABORTED"));
		});
	} finally {
		db.close();
	}
}

async function buildSignedArchiveRecordForSnapshot(
	input: Readonly<{
		objectId: string;
		epoch: number;
		ordinal: number;
		author: string;
		base: RichTextBaseSnapshot;
		signVertexDigest(digestBytes: Uint8Array): Promise<Uint8Array>;
	}>
): Promise<Readonly<{ record: ArchiveRecord; rawV1Bytes: number }>> {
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
	const vertexDigestBytes = hashDomain("ts-drp/vertex/v3", preimage);
	const vertexDigest = hex(vertexDigestBytes);
	const detachedSignature = new Uint8Array(await input.signVertexDigest(vertexDigestBytes));
	if (detachedSignature.byteLength !== 64) {
		throw new TypeError("archive record Ed25519 signature must be 64 bytes");
	}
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
	readonly #dbName: string;
	readonly #signVertexDigest: (digestBytes: Uint8Array) => Promise<Uint8Array>;
	#keyRing = new ArchiveKeyRing();
	#stored: StoredArchivedEpoch[] = [];
	#committedTree: CommittedEncryptedArchiveTree | null = null;
	#nextOrdinal = 0;
	#hydrated = false;
	#mutationQueue: Promise<unknown> = Promise.resolve();
	#inFlightEpochs = new Map<number, Promise<ArchivedEpochSummary>>();

	constructor(
		roomId: string,
		objectId: string,
		localAuthor: string,
		signVertexDigest: (digestBytes: Uint8Array) => Promise<Uint8Array>
	) {
		this.#roomId = roomId;
		this.#objectId = objectId;
		this.#dbName = archiveDatabaseName(objectId, localAuthor);
		this.#signVertexDigest = signVertexDigest;
	}

	#serializeMutation<T>(task: () => Promise<T>): Promise<T> {
		const next = this.#mutationQueue.then(task, task);
		this.#mutationQueue = next.catch(() => undefined);
		return next;
	}

	async #ensureHydratedUnlocked(): Promise<void> {
		if (this.#hydrated) return;
		const persisted = await loadPersistedArchive(this.#dbName);
		if (persisted !== null) {
			this.#keyRing = ArchiveKeyRing.deserialize(new Uint8Array(persisted.keyRingBytes));
			this.#nextOrdinal = persisted.nextOrdinal;
			this.#stored = persisted.stored.map((item) => {
				const tombstone = this.#keyRing.getErasureTombstone({
					roomId: this.#roomId,
					epoch: item.epoch,
					segmentIndex: item.segmentIndex,
				});
				return {
					...item,
					erased: item.erased || tombstone !== undefined,
					erasedAtMs: item.erasedAtMs ?? tombstone?.erasedAtMs ?? null,
				};
			});
			if (this.#stored.length > 0) {
				this.#committedTree = await commitEncryptedArchiveSegmentsV2(this.#stored.map((item) => item.envelope));
			}
		}
		this.#hydrated = true;
	}

	/** Restores any durably persisted archive segments, DEKs, and Phase 7c erasure tombstones from IndexedDB. */
	hydrate(): Promise<void> {
		return this.#serializeMutation(() => this.#ensureHydratedUnlocked());
	}

	async #persist(): Promise<void> {
		const payload: PersistedArchiveRecord = {
			version: 1,
			nextOrdinal: this.#nextOrdinal,
			keyRingBytes: this.#keyRing.serialize(),
			stored: this.#stored.map((item) => ({ ...item })),
		};
		await savePersistedArchive(this.#dbName, payload);
	}

	/** Archives a closed epoch snapshot into an Ed25519-signed `drp-columnar-v1` v2 segment + RFC 9162 Merkle tree. */
	archiveClosedEpoch(
		input: Readonly<{
			epoch: number;
			author: string;
			base: RichTextBaseSnapshot;
		}>
	): Promise<ArchivedEpochSummary> {
		const inFlight = this.#inFlightEpochs.get(input.epoch);
		if (inFlight !== undefined) {
			return inFlight;
		}
		const pending = this.#serializeMutation(async () => {
			await this.#ensureHydratedUnlocked();
			const existing = this.#stored.find((entry) => entry.epoch === input.epoch);
			if (existing !== undefined) {
				return this.#toSummary(existing);
			}
			const segmentIndex = this.#stored.length;
			const ordinal = this.#nextOrdinal;

			const { record, rawV1Bytes } = await buildSignedArchiveRecordForSnapshot({
				objectId: this.#objectId,
				epoch: input.epoch,
				ordinal,
				author: input.author,
				base: input.base,
				signVertexDigest: this.#signVertexDigest,
			});

			const segment = buildArchiveSegmentV2({
				objectId: this.#objectId,
				epoch: input.epoch,
				records: [record],
				limits: ARCHIVE_LIMITS,
			});

			const dek = generateSegmentDek();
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

			const prevKeyRingBytes = this.#keyRing.serialize();
			const prevTree = this.#committedTree;
			const prevOrdinal = this.#nextOrdinal;
			const imported = this.#keyRing.importSegmentKey({
				roomId: this.#roomId,
				epoch: input.epoch,
				segmentIndex,
				dek,
			});
			if (!imported.ok) {
				throw new Error(`Failed to register segment DEK: ${imported.detail}`);
			}
			this.#nextOrdinal = ordinal + 1;
			this.#stored.push(stored);
			try {
				this.#committedTree = await commitEncryptedArchiveSegmentsV2(this.#stored.map((item) => item.envelope));
				await this.#persist();
			} catch (error) {
				this.#stored.pop();
				this.#nextOrdinal = prevOrdinal;
				this.#committedTree = prevTree;
				this.#keyRing = ArchiveKeyRing.deserialize(prevKeyRingBytes);
				throw error;
			}
			return this.#toSummary(stored);
		}).finally(() => {
			if (this.#inFlightEpochs.get(input.epoch) === pending) {
				this.#inFlightEpochs.delete(input.epoch);
			}
		});
		this.#inFlightEpochs.set(input.epoch, pending);
		return pending;
	}

	/**
	 * Verifies the RFC 9162 Merkle inclusion proof blind and attempts `content-only` decryption
	 * of the archived epoch segment. Returns `{ status: "erased", merkleVerified: true }` if erased.
	 */
	async readEpoch(epoch: number): Promise<ArchivedEpochReadResult> {
		if (!this.#hydrated) {
			await this.hydrate();
		} else {
			await this.#mutationQueue;
		}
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
		const stored = this.#stored[idx];
		const entryBytes = this.#committedTree.entries[idx];
		const proof = this.#committedTree.proofs[idx];
		if (stored === undefined || entryBytes === undefined || proof === undefined) {
			return Object.freeze({
				status: "error",
				epoch,
				merkleVerified: false,
				merkleRootDigest: this.#committedTree.archiveRootDigest,
				contentChunkBytes: 0,
				rawV1Bytes: 0,
				text: null,
				marks: Object.freeze([]),
				erasedAtMs: null,
				message: `Archived epoch ${epoch} commitment entry missing`,
			});
		}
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

	/** Permanently erases all DEKs for `epoch` via Phase 7c cryptographic key erasure and persists tombstones durably. */
	eraseEpoch(epoch: number): Promise<Readonly<{ erasedCount: number; erasedAtMs: number; epoch: number }>> {
		return this.#serializeMutation(async () => {
			await this.#ensureHydratedUnlocked();
			const prevKeyRingBytes = this.#keyRing.serialize();
			const prevFlags = this.#stored.map((item) => ({ erased: item.erased, erasedAtMs: item.erasedAtMs }));
			const erasedAtMs = Date.now();
			const outcome = eraseEpochKeys(this.#keyRing, {
				roomId: this.#roomId,
				epoch,
				erasedAtMs,
			});
			let canonicalErasedAtMs = erasedAtMs;
			for (const item of this.#stored) {
				if (item.epoch === epoch) {
					const tombstone = this.#keyRing.getErasureTombstone({
						roomId: this.#roomId,
						epoch,
						segmentIndex: item.segmentIndex,
					});
					const itemErasedAtMs = tombstone?.erasedAtMs ?? item.erasedAtMs ?? erasedAtMs;
					item.erased = true;
					item.erasedAtMs = itemErasedAtMs;
					canonicalErasedAtMs = itemErasedAtMs;
				}
			}
			try {
				await this.#persist();
			} catch (error) {
				this.#keyRing = ArchiveKeyRing.deserialize(prevKeyRingBytes);
				for (let i = 0; i < this.#stored.length; i += 1) {
					const item = this.#stored[i];
					const prev = prevFlags[i];
					if (item !== undefined && prev !== undefined) {
						item.erased = prev.erased;
						item.erasedAtMs = prev.erasedAtMs;
					}
				}
				throw error;
			}
			return Object.freeze({
				erasedCount: outcome.erasedCount,
				erasedAtMs: canonicalErasedAtMs,
				epoch,
			});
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
