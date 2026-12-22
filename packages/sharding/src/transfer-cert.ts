import { compareBytes, decodeCanonical, deepCloneCanonical, encodeCanonical, hashDomain } from "@ts-drp/canonical";
import {
	type ArchiveSegment,
	buildMerkleTree,
	type InclusionProof,
	inclusionProof,
	type MerkleTree,
	readArchiveSegment,
	verifyArchiveIndexEntry,
	verifyInclusion,
} from "@ts-drp/compaction";

import { verifyEpochSealCert } from "./authority-chain.js";
import {
	bytesToHex,
	canonicalDomainHashHex,
	hexToBytes,
	isDigestHex,
	isValidIdentifier,
	isValidObjectId,
} from "./crypto.js";
import {
	type AuthorityChain,
	type ObjectTrustPin,
	type ObservedAuthorityHandoff,
	SHARDING_DOMAINS,
	type TransferArchivedCutProof,
	type TransferCert,
	type TransferCertVerifyResult,
	type TransferLiveCutProof,
	type TransferReservation,
} from "./types.js";

type TransferOp = Pick<TransferCert, "srcObjectId" | "epoch" | "opRef" | "reservation">;
type MintInput = TransferOp & Pick<TransferCert, "authorityChain" | "sealCert">;
type LiveCert = TransferCert & { readonly cutProof: TransferLiveCutProof };

/**
 * The compaction index authenticates a segment digest and an ordinal range.
 * Carry the segment containing the source's closing transfer-cut record so a
 * destination needs neither a storage lookup nor an unauthenticated mapping.
 */
export interface TransferArchiveEvidence
	extends Pick<
		TransferArchivedCutProof,
		"archiveRootSealCert" | "archiveIndexInclusionProof" | "exactCanonicalArchiveIndexEntryBytes"
	> {
	readonly archiveSegment: Pick<ArchiveSegment, "exactCanonicalDescriptorBytes" | "chunks">;
	/** May include handoffs that occurred after the original seal. */
	readonly authorityChain?: AuthorityChain;
}
type ArchivedProof = TransferArchivedCutProof & Pick<TransferArchiveEvidence, "archiveSegment">;
type ArchivedCert = TransferCert & { readonly cutProof: ArchivedProof };

/** Returns null for a well-formed reserve payload. */
export function validateTransferReservation(reservation: TransferReservation): string | null {
	if (!reservation || !isValidIdentifier(reservation.assetId)) return "invalid-asset-id";
	if (!isValidObjectId(reservation.srcObjectId)) return "invalid-source-object-id";
	if (!isValidObjectId(reservation.dstObjectId)) return "invalid-destination-object-id";
	if (reservation.srcObjectId === reservation.dstObjectId) return "same-source-and-destination";
	if (!isValidIdentifier(reservation.owner)) return "invalid-owner";
	if (!isValidIdentifier(reservation.recipient)) return "invalid-recipient";
	if (!isValidIdentifier(reservation.nonce)) return "invalid-nonce";
	if (!Number.isSafeInteger(reservation.ttlEpochs) || reservation.ttlEpochs <= 0) return "invalid-ttl-epochs";
	if (reservation.metadataDigest !== undefined && !isDigestHex(reservation.metadataDigest))
		return "invalid-metadata-digest";
	return null;
}

function reservationPayload(reservation: TransferReservation): TransferReservation {
	const error = validateTransferReservation(reservation);
	if (error !== null) throw new TypeError(error);
	const { assetId, srcObjectId, dstObjectId, owner, recipient, nonce, ttlEpochs, metadataDigest } = reservation;
	return {
		assetId,
		srcObjectId,
		dstObjectId,
		owner,
		recipient,
		nonce,
		ttlEpochs,
		...(metadataDigest === undefined ? {} : { metadataDigest }),
	};
}

/** Stable reservation identity across live and archived proofs. */
export function computeReservationDigest(reservation: TransferReservation): string {
	return canonicalDomainHashHex(SHARDING_DOMAINS.transferReservation, reservationPayload(reservation));
}

/** Encode only the operation fields, even when called with an entire certificate. */
export function encodeTransferOpLeaf({ srcObjectId, epoch, opRef, reservation }: TransferOp): Uint8Array {
	if (!Number.isSafeInteger(epoch) || epoch < 0) throw new TypeError("invalid-epoch");
	if (!isValidIdentifier(opRef)) throw new TypeError("invalid-op-ref");
	if (srcObjectId !== reservation.srcObjectId) throw new TypeError("source-mismatch");
	return encodeCanonical({
		kind: "ts-drp-transfer-reserve",
		version: 1,
		srcObjectId,
		epoch,
		opRef,
		reservation: reservationPayload(reservation),
	});
}

/** Domain-separated operation identifier. CT inclusion uses the raw encoded leaf. */
export function computeTransferOpLeafDigest(input: TransferOp): string {
	return bytesToHex(hashDomain(SHARDING_DOMAINS.transferOpLeaf, encodeTransferOpLeaf(input)));
}

/** The source seal commits to this exact preimage in both proof modes. */
export function computeTransferCutDigest(
	objectId: string,
	epoch: number,
	opMerkleRoot: string,
	aclDigest: string,
	opTreeSize: number
): string {
	if (
		!isValidObjectId(objectId) ||
		!Number.isSafeInteger(epoch) ||
		epoch < 0 ||
		!isDigestHex(opMerkleRoot) ||
		!Number.isSafeInteger(opTreeSize) ||
		opTreeSize < 0 ||
		!isDigestHex(aclDigest)
	) {
		throw new TypeError("invalid-transfer-cut");
	}
	return canonicalDomainHashHex("ts-drp/sharding-transfer-cut/v1", {
		objectId,
		epoch,
		opMerkleRoot,
		aclDigest,
		opTreeSize,
	});
}

/** Build a CT tree from the exact, ordered operation encodings. */
export async function buildEpochOpMerkleTree(leaves: readonly Uint8Array[]): Promise<{
	readonly rootHex: string;
	readonly tree: MerkleTree;
	getInclusionProof(index: number): InclusionProof;
}> {
	const tree = await buildMerkleTree(leaves);
	return { rootHex: bytesToHex(tree.root), tree, getInclusionProof: (index) => inclusionProof(tree, index) };
}

/**
 * A control record for the closed source graph, outside the data-op tree.
 * The segment descriptor supplies objectId and epoch. Including the count
 * also authenticates the op proof's tree size once the cut is archived.
 */
export function transferCutRecord(
	cutDigest: string,
	opTreeSize: number
): {
	readonly kind: "ts-drp-transfer-cut";
	readonly version: 1;
	readonly cutDigest: string;
	readonly opTreeSize: number;
} {
	if (!isDigestHex(cutDigest) || !Number.isSafeInteger(opTreeSize) || opTreeSize < 0)
		throw new TypeError("invalid-transfer-cut-record");
	return { kind: "ts-drp-transfer-cut", version: 1, cutDigest, opTreeSize };
}

// Bound decoding and decompression of the single witnessed archive segment.
const segmentLimits = {
	maxSegmentBytes: 16 * 1024 * 1024,
	chunkBytes: 16 * 1024 * 1024,
	maxChunks: 65536,
	maxRecordsPerSegment: 65536,
	maxSegments: 1,
};

function verifyArchiveBinding(
	proof: TransferArchivedCutProof & Partial<TransferArchiveEvidence>,
	objectId: string
): string | null {
	const {
		archiveRootSealCert: seal,
		archiveIndexInclusionProof: path,
		exactCanonicalArchiveIndexEntryBytes: bytes,
	} = proof;
	if (path.treeSize !== seal.archiveIndexSize) return "archive-index-size-mismatch";
	// This public compaction API calls verifyAndDecodeArchiveIndexEntry internally.
	if (!verifyArchiveIndexEntry(bytes, path, seal.archiveIndexRoot)) return "invalid-archive-index-inclusion";
	const entry = decodeCanonical(bytes) as Record<string, unknown>;
	if (entry.objectId !== objectId) return "archive-object-mismatch";
	if (!isDigestHex(entry.segmentDigest)) return "invalid-archive-segment-digest";
	try {
		if (!proof.archiveSegment) return "missing-archive-segment";
		const { exactCanonicalDescriptorBytes, chunks } = proof.archiveSegment;
		if (!Array.isArray(chunks) || chunks.length > segmentLimits.maxChunks) return "invalid-archive-segment-chunks";
		const records = readArchiveSegment({
			exactCanonicalDescriptorBytes,
			expectedSegmentDigest: entry.segmentDigest,
			chunks: new Map(chunks.map((chunk) => [chunk.digest, chunk.bytes])),
			limits: segmentLimits,
		});
		const descriptor = decodeCanonical(exactCanonicalDescriptorBytes) as Record<string, unknown>;
		if (descriptor.epoch !== proof.archivedEpoch) return "archive-epoch-mismatch";
		const plan = descriptor.chunks;
		if (
			!Array.isArray(plan) ||
			plan.length !== chunks.length ||
			chunks.some((chunk, index) => chunk.index !== index || plan[index].digest !== chunk.digest)
		)
			return "archive-segment-chunk-mismatch";
		for (const key of ["objectId", "payloadDigest", "startOrdinal", "endOrdinal", "recordCount"]) {
			if (descriptor[key] !== entry[key]) return "archive-segment-entry-mismatch";
		}
		const expected = encodeCanonical(transferCutRecord(proof.archivedCutDigest, proof.opInclusionProof.treeSize));
		for (const record of records) {
			const vertex = decodeCanonical(record.exactCanonicalPreimageBytes) as Record<string, unknown>;
			if (compareBytes(encodeCanonical(vertex.operation), expected) === 0) return null;
		}
		return "archive-cut-record-mismatch";
	} catch {
		return "invalid-archive-segment";
	}
}

/** Verify from the caller's source pin alone. TTL enforcement belongs to the saga. */
export function verifyTransferCert(
	input: TransferCert,
	expectedSrcPin: ObjectTrustPin,
	options?: { expectedDstObjectId?: string; observedHandoffs?: readonly ObservedAuthorityHandoff[] | undefined }
): TransferCertVerifyResult {
	try {
		const cert = deepCloneCanonical(input);
		if (cert.kind !== "ts-drp-transfer-cert" || cert.version !== 1)
			return { ok: false, reason: "invalid-transfer-cert-header" };
		const {
			srcObjectId,
			epoch,
			reservation,
			sealCert,
			authorityChain,
			cutProof: proof,
			exactCanonicalOpLeafBytes: leaf,
		} = cert;
		if (srcObjectId !== expectedSrcPin.objectId || reservation.srcObjectId !== srcObjectId)
			return { ok: false, reason: "source-mismatch" };
		if (options?.expectedDstObjectId !== undefined && reservation.dstObjectId !== options.expectedDstObjectId)
			return { ok: false, reason: "destination-mismatch" };
		const error = validateTransferReservation(reservation);
		if (error !== null) return { ok: false, reason: error };
		if (computeReservationDigest(reservation) !== cert.reservationDigest)
			return { ok: false, reason: "reservation-digest-mismatch" };
		if (sealCert.epoch !== epoch) return { ok: false, reason: "seal-epoch-mismatch" };
		if (!isValidIdentifier(cert.opRef)) return { ok: false, reason: "invalid-op-ref" };
		if (!(leaf instanceof Uint8Array) || compareBytes(leaf, encodeTransferOpLeaf(cert)) !== 0)
			return { ok: false, reason: "op-leaf-mismatch" };
		const seal = verifyEpochSealCert(sealCert, authorityChain, expectedSrcPin, options?.observedHandoffs);
		if (!seal.ok) return seal;
		if (proof.mode !== "live" && proof.mode !== "archived") return { ok: false, reason: "invalid-cut-proof-mode" };
		const root = proof.mode === "live" ? proof.opMerkleRoot : proof.archivedOpMerkleRoot;
		if (
			!isDigestHex(root) ||
			computeTransferCutDigest(srcObjectId, epoch, root, sealCert.aclDigest, proof.opInclusionProof.treeSize) !==
				sealCert.cutDigest
		) {
			return { ok: false, reason: "cut-digest-mismatch" };
		}
		if (proof.mode === "archived") {
			if (proof.archivedEpoch !== epoch) return { ok: false, reason: "archived-epoch-mismatch" };
			if (proof.archivedCutDigest !== sealCert.cutDigest) return { ok: false, reason: "archived-cut-digest-mismatch" };
			const archived = verifyEpochSealCert(
				proof.archiveRootSealCert,
				authorityChain,
				expectedSrcPin,
				options?.observedHandoffs
			);
			if (!archived.ok) return { ok: false, reason: "archive-root:" + archived.reason };
			if (archived.cert.epoch <= epoch) return { ok: false, reason: "archive-root-epoch-not-later" };
			const bindingError = verifyArchiveBinding(proof, srcObjectId);
			if (bindingError !== null) return { ok: false, reason: bindingError };
		}
		const rootBytes = hexToBytes(root);
		if (!rootBytes || !verifyInclusion(leaf, proof.opInclusionProof, rootBytes))
			return { ok: false, reason: "invalid-op-inclusion" };
		// Only authenticated reservation fields cross the verification boundary.
		return {
			ok: true,
			cert: { ...baseCert(cert), cutProof: proof },
			mode: proof.mode,
			verifiedAuthority: seal.authority,
		};
	} catch {
		return { ok: false, reason: "malformed-transfer-cert" };
	}
}

function checked<T extends TransferCert>(cert: T, pin: ObjectTrustPin): T {
	const result = verifyTransferCert(cert, pin);
	if (!result.ok) throw new TypeError(result.reason);
	return cert;
}

function baseCert(input: MintInput): Omit<TransferCert, "cutProof"> {
	const { srcObjectId, epoch, opRef, sealCert, authorityChain } = input;
	const reservation = reservationPayload(input.reservation);
	return {
		kind: "ts-drp-transfer-cert",
		version: 1,
		srcObjectId,
		epoch,
		opRef,
		reservation,
		sealCert,
		authorityChain,
		reservationDigest: computeReservationDigest(reservation),
		exactCanonicalOpLeafBytes: encodeTransferOpLeaf(input),
	};
}

/** Refuse to mint against a different sealed cut or an invalid authority chain. */
export function mintLiveTransferCert(input: MintInput & Omit<TransferLiveCutProof, "mode">): LiveCert {
	const { opMerkleRoot, opInclusionProof } = input;
	return checked<LiveCert>(
		{ ...baseCert(input), cutProof: { mode: "live", opMerkleRoot, opInclusionProof } },
		input.authorityChain.pin
	);
}

/** Mint directly from archived evidence and the original reserve seal. */
export function mintArchivedTransferCert(
	input: MintInput &
		TransferArchiveEvidence &
		Pick<TransferArchivedCutProof, "archivedOpMerkleRoot" | "opInclusionProof">
): ArchivedCert {
	const {
		archivedOpMerkleRoot,
		opInclusionProof,
		archiveRootSealCert,
		exactCanonicalArchiveIndexEntryBytes,
		archiveIndexInclusionProof,
		archiveSegment,
	} = input;
	const cutProof: ArchivedProof = {
		mode: "archived",
		archivedEpoch: input.epoch,
		archivedCutDigest: input.sealCert.cutDigest,
		archivedOpMerkleRoot,
		opInclusionProof,
		archiveRootSealCert,
		exactCanonicalArchiveIndexEntryBytes,
		archiveIndexInclusionProof,
		archiveSegment,
	};
	return checked({ ...baseCert(input), cutProof }, input.authorityChain.pin);
}

/** Preserve the original trust root when extending the chain to the archive seal. */
export function upgradeTransferCertToArchived(
	liveCert: TransferCert,
	archiveEvidence: TransferArchiveEvidence
): ArchivedCert {
	if (liveCert.cutProof.mode !== "live") throw new TypeError("expected-live-transfer-cert");
	checked(liveCert, liveCert.authorityChain.pin);
	const { opMerkleRoot, opInclusionProof } = liveCert.cutProof;
	const { authorityChain = liveCert.authorityChain } = archiveEvidence;
	return mintArchivedTransferCert({
		...archiveEvidence,
		...liveCert,
		authorityChain: { ...authorityChain, pin: liveCert.authorityChain.pin },
		archivedOpMerkleRoot: opMerkleRoot,
		opInclusionProof,
	});
}

/** Canonical wire encoding preserves all proof, key and signature bytes. */
export function encodeTransferCert(cert: TransferCert): Uint8Array {
	return encodeCanonical(cert);
}

/** Decode untrusted wire data. Call verifyTransferCert with an independent pin before use. */
export function decodeTransferCert(bytes: Uint8Array): TransferCert {
	const cert = decodeCanonical(bytes) as TransferCert;
	if (
		cert?.kind !== "ts-drp-transfer-cert" ||
		cert.version !== 1 ||
		!(cert.exactCanonicalOpLeafBytes instanceof Uint8Array) ||
		compareBytes(encodeTransferCert(cert), bytes) !== 0
	)
		throw new TypeError("invalid-transfer-cert-encoding");
	return cert;
}
