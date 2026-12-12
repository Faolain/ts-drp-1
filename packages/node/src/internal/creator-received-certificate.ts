import { compareBytes, decodeCanonical, encodeCanonical } from "@ts-drp/canonical";
import {
	CREATOR_AUTHOR_ISSUANCE_FRONTIERS_MAX_RECORD_BYTES,
	CREATOR_AUTHOR_SETTLEMENT_MAX_RECORD_BYTES,
} from "@ts-drp/protocol-v3/creator-author-issuance-frontiers";
import {
	CREATOR_REATTACHMENT_CHECKPOINT_MAX_BYTES,
	decodeCreatorReattachmentCheckpoint,
} from "@ts-drp/protocol-v3/creator-checkpoint";
import { CREATOR_ISSUANCE_RETIREMENT_MAX_RECORD_BYTES } from "@ts-drp/protocol-v3/creator-issuance-retirement";
import { capturePromotionBytes, capturePromotionRecord } from "@ts-drp/protocol-v3/internal/creator-forward-promotion";
import { AHE_BOUNDED_READ_LIMITS, type GenerationId, type GenerationRef, parseGenerationId } from "@ts-drp/storage";
import { SNAPSHOT_RECEIVED_CERTIFICATE_MAX_BYTES } from "@ts-drp/storage/snapshot-transfer";

import { CREATOR_CLOSE_HISTORY_MAX_BYTES } from "./creator-close-history.js";

const ED25519_PUBLIC_KEY_HEX = /^[0-9a-f]{64}$/u;

export interface ReceivedCertificate {
	readonly kind: "creator-received-recovery-certificate-1" | "creator-received-checkpoint-certificate-1";
	readonly pinnedGenesisAnchorDigest: string;
	readonly exactCanonicalOldHeadBytes: Uint8Array;
	readonly currentTrustRef: GenerationRef;
	readonly exactCanonicalCutValueBytes: Uint8Array;
	readonly exactCanonicalCommitQcBytes: Uint8Array;
	readonly exactCanonicalTrustStateRecordBytes: Uint8Array;
	readonly exactCanonicalSettlementBytes: Uint8Array | null;
	readonly exactCanonicalHistoryBytes: Uint8Array;
	readonly exactCanonicalRetirementBytes?: Uint8Array;
	readonly exactCanonicalAggregateBytes?: Uint8Array;
	readonly exactCanonicalReattachmentCheckpointBytes?: Uint8Array;
	readonly sealedReplayDigest: string;
	readonly sealedReplayRowCount: number;
	readonly sealedReplayByteCharge: number;
	readonly candidateGenerationId: GenerationId;
	readonly candidateClosureDigest: string;
}

const RECEIVED_CERTIFICATE_KEYS = Object.freeze([
	"kind",
	"pinnedGenesisAnchorDigest",
	"exactCanonicalOldHeadBytes",
	"currentTrustRef",
	"exactCanonicalCutValueBytes",
	"exactCanonicalCommitQcBytes",
	"exactCanonicalTrustStateRecordBytes",
	"exactCanonicalSettlementBytes",
	"exactCanonicalHistoryBytes",
	"sealedReplayDigest",
	"sealedReplayRowCount",
	"sealedReplayByteCharge",
	"candidateGenerationId",
	"candidateClosureDigest",
]);
// Frozen codec charges one root plus four items per record field (entry
// reservation and decoded key/value). The only nested record is the two-field ref.
const RECEIVED_CERTIFICATE_MAX_ITEMS = 1 + 4 * (RECEIVED_CERTIFICATE_KEYS.length + 2);
const NONE_RECEIVED_CERTIFICATE_KEYS = Object.freeze([
	...RECEIVED_CERTIFICATE_KEYS,
	"exactCanonicalRetirementBytes",
	"exactCanonicalAggregateBytes",
]);
const NONE_RECEIVED_CERTIFICATE_MAX_ITEMS = 1 + 4 * (NONE_RECEIVED_CERTIFICATE_KEYS.length + 2);
const CHECKPOINT_RECEIVED_CERTIFICATE_KEYS = Object.freeze([
	...RECEIVED_CERTIFICATE_KEYS,
	"exactCanonicalReattachmentCheckpointBytes",
]);

export function encodeReceivedCertificate(value: ReceivedCertificate): Uint8Array {
	return encodeCanonical(value, {
		maxBytes: SNAPSHOT_RECEIVED_CERTIFICATE_MAX_BYTES,
		maxDepth: 2,
		maxItems:
			value.exactCanonicalSettlementBytes === null || value.kind === "creator-received-checkpoint-certificate-1"
				? NONE_RECEIVED_CERTIFICATE_MAX_ITEMS
				: RECEIVED_CERTIFICATE_MAX_ITEMS,
	});
}

/** Internal syntax owner only; parsing never authenticates replay or grants adoption. */
export function openReceivedCertificate(bytes: Uint8Array): ReceivedCertificate {
	const decoded = decodeCanonical(bytes, {
		maxBytes: SNAPSHOT_RECEIVED_CERTIFICATE_MAX_BYTES,
		maxDepth: 2,
		maxItems: NONE_RECEIVED_CERTIFICATE_MAX_ITEMS,
	});
	const value =
		capturePromotionRecord(decoded, RECEIVED_CERTIFICATE_KEYS) ??
		capturePromotionRecord(decoded, NONE_RECEIVED_CERTIFICATE_KEYS) ??
		capturePromotionRecord(decoded, CHECKPOINT_RECEIVED_CERTIFICATE_KEYS);
	const checkpoint = value?.kind === "creator-received-checkpoint-certificate-1";
	if (
		value === undefined ||
		(value.kind !== "creator-received-recovery-certificate-1" && !checkpoint) ||
		checkpoint !== Object.hasOwn(value, "exactCanonicalReattachmentCheckpointBytes") ||
		(checkpoint && value.exactCanonicalSettlementBytes === null)
	)
		throw new TypeError("creator received certificate schema is invalid");
	for (const key of ["pinnedGenesisAnchorDigest", "sealedReplayDigest", "candidateClosureDigest"] as const)
		if (typeof value[key] !== "string" || !ED25519_PUBLIC_KEY_HEX.test(value[key]))
			throw new TypeError("creator received certificate digest is invalid");
	for (const key of ["sealedReplayRowCount", "sealedReplayByteCharge"] as const)
		if (!Number.isSafeInteger(value[key]) || Number(value[key]) < 0)
			throw new TypeError("creator received certificate replay is invalid");
	const generation =
		typeof value.candidateGenerationId === "string"
			? parseGenerationId(value.candidateGenerationId)
			: { ok: false as const };
	const trust = capturePromotionRecord(value.currentTrustRef, ["digest", "byteLength"]);
	if (
		!generation.ok ||
		trust === undefined ||
		typeof trust.digest !== "string" ||
		!ED25519_PUBLIC_KEY_HEX.test(trust.digest) ||
		!Number.isSafeInteger(trust.byteLength) ||
		Number(trust.byteLength) < 1 ||
		Number(trust.byteLength) > AHE_BOUNDED_READ_LIMITS.maxBlobBytes
	)
		throw new TypeError("creator received certificate native identity is invalid");
	const carriers: Record<string, Uint8Array | null> = {};
	if (checkpoint) {
		const bytes = capturePromotionBytes(
			value.exactCanonicalReattachmentCheckpointBytes,
			CREATOR_REATTACHMENT_CHECKPOINT_MAX_BYTES
		);
		if (bytes === undefined || decodeCreatorReattachmentCheckpoint(bytes) === undefined)
			throw new TypeError("creator received checkpoint carrier is invalid");
		carriers.exactCanonicalReattachmentCheckpointBytes = bytes;
	}
	for (const [key, maximum] of [
		["exactCanonicalOldHeadBytes", AHE_BOUNDED_READ_LIMITS.maxHeadBytes],
		["exactCanonicalCutValueBytes", AHE_BOUNDED_READ_LIMITS.maxBlobBytes],
		["exactCanonicalCommitQcBytes", AHE_BOUNDED_READ_LIMITS.maxBlobBytes],
		["exactCanonicalTrustStateRecordBytes", AHE_BOUNDED_READ_LIMITS.maxBlobBytes],
		["exactCanonicalSettlementBytes", CREATOR_AUTHOR_SETTLEMENT_MAX_RECORD_BYTES],
		["exactCanonicalHistoryBytes", CREATOR_CLOSE_HISTORY_MAX_BYTES],
	] as const) {
		if (key === "exactCanonicalSettlementBytes" && value[key] === null) {
			carriers[key] = null;
			continue;
		}
		const carrier = capturePromotionBytes(value[key], maximum);
		if (carrier === undefined) throw new TypeError("creator received certificate carrier is invalid");
		carriers[key] = carrier;
	}
	for (const [key, maximum] of [
		["exactCanonicalRetirementBytes", CREATOR_ISSUANCE_RETIREMENT_MAX_RECORD_BYTES],
		["exactCanonicalAggregateBytes", CREATOR_AUTHOR_ISSUANCE_FRONTIERS_MAX_RECORD_BYTES],
	] as const) {
		if (value.exactCanonicalSettlementBytes !== null) {
			if (value[key] !== undefined) throw new TypeError("creator received none companions differ");
			continue;
		}
		const carrier = capturePromotionBytes(value[key], maximum);
		if (carrier === undefined) throw new TypeError("creator received none companion is invalid");
		carriers[key] = carrier;
	}
	const certificate = Object.freeze({
		...value,
		...carriers,
		candidateGenerationId: generation.value,
		currentTrustRef: Object.freeze({ digest: trust.digest, byteLength: trust.byteLength }),
	}) as unknown as ReceivedCertificate;
	if (compareBytes(bytes, encodeReceivedCertificate(certificate)) !== 0)
		throw new TypeError("creator received certificate is noncanonical");
	return certificate;
}
