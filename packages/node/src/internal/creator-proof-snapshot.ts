import { compareBytes, decodeCanonical } from "@ts-drp/canonical";
import {
	decodeColumnarSnapshotV2,
	transcodeV1SnapshotPayloadToColumnarV2,
} from "@ts-drp/protocol-v3/internal/creator-forward-promotion";

/** Retain only a reversible columnar copy. Equality and prospective charges still use exact signed v1 bytes. */
export function compactProofSnapshot(
	bytes: Uint8Array
): Readonly<{ byteLength: number; open(): Uint8Array }> | undefined {
	try {
		const payload = decodeCanonical(bytes) as { kind?: string; acl?: { version?: number; members?: unknown[] } };
		if (
			payload?.kind !== "drp-snapshot-payload" ||
			payload.acl?.version !== 3 ||
			!Array.isArray(payload.acl.members) ||
			payload.acl.members.length <= 64
		)
			return undefined;
		const { compressedBytes, payloadDigest } = transcodeV1SnapshotPayloadToColumnarV2(bytes, {
			maxV1InputBytes: bytes.byteLength,
		});
		if (compressedBytes.byteLength >= bytes.byteLength) return undefined;
		const open = (): Uint8Array => {
			const result = decodeColumnarSnapshotV2(compressedBytes, { expectedPayloadDigest: payloadDigest });
			if (!result.ok) throw new TypeError("invalid retained creator snapshot");
			return result.snapshot.canonicalV1PayloadBytes;
		};
		if (compareBytes(open(), bytes) !== 0) return undefined;
		return Object.freeze({ byteLength: compressedBytes.byteLength, open });
	} catch {
		// A v1 application outside the columnar domain keeps its original carrier.
		return undefined;
	}
}
