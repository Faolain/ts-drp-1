import { encodeCanonical, hashDomain } from "@ts-drp/canonical";
import { CompactMerkleAccumulator, verifyInclusion } from "@ts-drp/compaction";
import {
	type ArchiveAppendCapacityBound,
	type ArchiveArtifactRef,
	type ArchiveCapacityDeclaration,
	type ArchiveIndexPosition,
	type ArchiveOperationLimits,
	type ArchiveStorage,
	type ArchiveStorageStatus,
	digestBlob,
} from "@ts-drp/storage";
import { expect } from "vitest";

// Stand-in closed epochs of the shape a creator archives (a descriptor, its index entry and its chunks), for the
// archive stores alone: no signatures and no room.

export const OBJECT = "creator:rolling-archive";
export const GENESIS = "a".repeat(64);
/** Small operation limits, so that a small budget is a valid one. */
export const SMALL: ArchiveOperationLimits = Object.freeze({
	maxArtifactBytes: 4096,
	maxAppendArtifacts: 16,
	maxAppendEncodedBytes: 8192,
	maxControlBytes: 8192,
	maxReadPageEntries: 8,
	maxReadPageBytes: 65_536,
	maxReadHandles: 2,
	maxQueuedCalls: 16,
});

const hex = (value: Uint8Array): string => Buffer.from(value).toString("hex");
const label = (domain: string, epoch: number): string => hex(hashDomain(domain, encodeCanonical(epoch)));
interface Artifact {
	readonly ref: ArchiveArtifactRef;
	readonly bytes: Uint8Array;
}
export interface Epoch {
	/** Record count of each of the epoch's segments. */
	readonly segments: readonly number[];
	readonly chunkBytes: number;
}

/** One creator's view of its archive: the closed epochs it appended and the next one's capacity. */
export class Creator {
	epoch = 0;
	ordinal = 0;
	accumulator = new CompactMerkleAccumulator();

	/** The artifacts the next epoch would append. */
	plan(input: Epoch): { artifacts: Artifact[]; entries: Artifact[] } {
		const artifacts: Artifact[] = [],
			entries: Artifact[] = [];
		let start = this.ordinal;
		for (const records of input.segments) {
			const chunks = [0, 1].map((index) => {
				const bytes = new Uint8Array(input.chunkBytes).fill(index + 1);
				new DataView(bytes.buffer).setUint32(0, start);
				const digest = hex(
					hashDomain(
						"ts-drp/archive-chunk/v3",
						encodeCanonical(OBJECT),
						encodeCanonical(start),
						encodeCanonical(index),
						bytes
					)
				);
				return {
					ref: { kind: "chunk" as const, digest, byteLength: bytes.byteLength, startOrdinal: start, chunkIndex: index },
					bytes,
				};
			});
			const descriptor = encodeCanonical({
				kind: "stand-in",
				start,
				chunks: chunks.map(({ ref }) => ({ digest: ref.digest })),
			});
			const segmentDigest = hex(hashDomain("ts-drp/archive-segment/v3", descriptor));
			const bytes = encodeCanonical({
				objectId: OBJECT,
				startOrdinal: start,
				endOrdinal: start + records - 1,
				recordCount: records,
				segmentDigest,
				payloadDigest: "b".repeat(64),
			});
			const digest = digestBlob(bytes);
			if (!digest.ok) throw new TypeError("digest");
			const entry = {
				ref: { kind: "index-entry" as const, digest: digest.value, byteLength: bytes.byteLength },
				bytes,
			};
			artifacts.push(
				{ ref: { kind: "segment", digest: segmentDigest, byteLength: descriptor.byteLength }, bytes: descriptor },
				entry,
				...chunks
			);
			entries.push(entry);
			start += records;
		}
		return { artifacts, entries };
	}

	declaration(expected: ArchiveIndexPosition, now: Epoch, next: Epoch): ArchiveCapacityDeclaration {
		const bound = (input: Epoch): ArchiveAppendCapacityBound => {
			const { artifacts, entries } = this.plan(input);
			// An index entry's ordinals grow, and so may the next epoch's entry.
			const lengths = artifacts.map(({ bytes }) => bytes.byteLength + 16);
			return {
				artifactBytes: lengths.reduce((total, length) => total + length, 0),
				artifactCount: artifacts.length,
				indexEntries: entries.length,
				maxArtifactBytes: Math.max(...lengths),
			};
		};
		return {
			objectId: OBJECT,
			pinnedGenesisAnchorDigest: GENESIS,
			sourceEpoch: this.epoch,
			sourceAnchorDigest: label("anchor", this.epoch),
			expected,
			current: bound(now),
			continuation: bound(next),
		};
	}

	/** Everything a message needs before it is signed. */
	async reserve(store: ArchiveStorage, now: Epoch, next: Epoch): Promise<void> {
		await store.reserveCapacity(this.declaration((await store.inspect()).position, now, next));
	}

	/** Closes one epoch into the archive, resuming whatever an earlier attempt left. */
	async close(store: ArchiveStorage, input: Epoch): Promise<void> {
		const expected: ArchiveIndexPosition = {
			revision: this.epoch,
			root: hex(this.accumulator.root()),
			size: this.accumulator.size,
			lastOrdinal: this.ordinal - 1,
		};
		// A turn of its own: the Node store never yields, and the test runner has to hear from its worker.
		await new Promise((resolve) => setImmediate(resolve));
		const { artifacts, entries } = this.plan(input);
		const next = CompactMerkleAccumulator.fromSnapshot(this.accumulator.snapshot());
		for (const { bytes } of entries) next.append(bytes);
		const begun = await store.beginAppend({
			objectId: OBJECT,
			pinnedGenesisAnchorDigest: GENESIS,
			sourceEpoch: this.epoch,
			sourceAnchorDigest: label("anchor", this.epoch),
			sourceCloseSetRoot: label("close", this.epoch),
			expected,
			targetRoot: hex(next.root()),
			artifacts: artifacts.map(({ ref }) => ref),
			indexEntries: entries.map(({ ref }) => ref),
		});
		if (begun.phase !== "committed") {
			for (const { ref, bytes } of artifacts)
				await store.writeArtifact({ intentDigest: begun.intentDigest, ref, bytes });
			await store.prepareAppend(begun.intentDigest);
			await store.commitPreparedAppend({ intentDigest: begun.intentDigest, expected });
		}
		this.accumulator = next;
		this.ordinal += input.segments.reduce((total, records) => total + records, 0);
		this.epoch++;
	}
}

export const stored = (status: ArchiveStorageStatus): number =>
	status.storedArtifactBytes + status.storedArtifactMetadataBytes + status.storedIndexMetadataBytes;

/** Reads every kept segment and proves each against the archive's signed root; the kept range must have no gap. */
export async function verifyKept(store: ArchiveStorage): Promise<ArchiveStorageStatus> {
	const status = await store.inspect();
	if (status.position.size === 0) return status;
	const read = await store.acquireRead(status.position);
	try {
		expect(read.kept).toEqual(status.kept);
		let next = status.kept.firstLeafIndex,
			ordinal = status.kept.firstOrdinal,
			artifacts = 0;
		for (let after: number | null = null; ; ) {
			const page = await read.readIndexPage({ afterLeafIndex: after, limit: 8 });
			if (page.length === 0) break;
			for (const { leafIndex, exactCanonicalEntryBytes, proof } of page) {
				expect(leafIndex, "the kept leaves have no gap").toBe(next++);
				expect(verifyInclusion(exactCanonicalEntryBytes, proof, Buffer.from(status.position.root, "hex"))).toBe(true);
				const { decodeCanonical } = await import("@ts-drp/canonical");
				const entry = decodeCanonical(exactCanonicalEntryBytes) as Record<string, number & string>;
				expect(entry.startOrdinal, "the kept records have no gap").toBe(ordinal);
				ordinal = entry.endOrdinal + 1;
				const segment = await read.readArtifact(await read.lookupArtifact(entry.segmentDigest));
				const { chunks } = decodeCanonical(segment) as { chunks: { digest: string }[] };
				for (const { digest } of chunks) await read.readArtifact(await read.lookupArtifact(digest));
				artifacts += 2 + chunks.length;
				after = leafIndex;
			}
		}
		expect(next, "the kept range ends at the newest epoch").toBe(status.position.size);
		expect(ordinal).toBe(status.position.lastOrdinal + 1);
		if (status.pending === null) expect(artifacts, "nothing else is stored").toBe(status.storedArtifacts);
	} finally {
		await read.release();
	}
	return status;
}
