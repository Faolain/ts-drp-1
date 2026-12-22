import { ed25519 } from "@noble/curves/ed25519.js";
import { compareBytes, decodeCanonical, deepCloneCanonical, encodeCanonical, hashDomain } from "@ts-drp/canonical";
import {
	type AccumulatorSnapshot,
	appendArchiveIndex,
	type ArchiveLimits,
	type ArchiveSegment,
	buildMerkleTree,
	type ClosedArchiveSourceRecord,
	type ClosedEpochArchive,
	CompactMerkleAccumulator,
	deriveCloseSetHistoryCommitment,
	EMPTY_MERKLE_ROOT,
	type EpochVertex,
	inclusionProof,
	produceClosedEpochArchive,
} from "@ts-drp/compaction";
import { creatorSuccessorAnchorFields } from "@ts-drp/protocol-v3/creator-close";
import {
	digestReceivedVertexPreimage,
	vertexCanonicalBytes,
} from "@ts-drp/protocol-v3/internal/received-vertex-authentication";
import type { LatchedAclSnapshot } from "@ts-drp/protocol-v3/latched-acl";

import {
	extractObservedAuthorityHandoffs,
	mintEpochSealCert,
	type SignerKeyMaterial,
	verifyAuthorityChain,
	verifyEpochSealCert,
	verifyObservedAuthorityHandoffs,
} from "./authority-chain.js";
import { bytesToHex, canonicalDomainHashHex, isDigestHex } from "./crypto.js";
import { mintGuildStateCert } from "./guild-delegation.js";
import {
	buildEpochOpMerkleTree,
	computeTransferCutDigest,
	encodeTransferOpLeaf,
	transferCutRecord,
	upgradeTransferCertToArchived,
	verifyTransferCert,
} from "./transfer-cert.js";
import type { AuthorityChain, EpochSealCert, GuildStateCert, ObjectTrustPin, TransferCert } from "./types.js";

/**
 * Bridge from a closed v3 room epoch to Track S certificates.
 *
 * Trust boundary. The room's own close evidence (Cut, commit QC, anchor signature) is verified by the room session,
 * under the room's trust profile. These adapters check that the pieces they are given belong together, and then sign
 * them again under the object's sharding authority chain. They do not verify a Cut's QC, so pass only bytes from a
 * session that has verified them. The types are structural, because this package does not depend on `@ts-drp/node`.
 */

const EPOCH_ANCHOR_DOMAIN = "ts-drp/epoch-anchor/v3";
const HARD_EPOCH_CUT_DOMAIN = "ts-drp/hard-epoch-cut/v3";
const EMPTY_ROOT = bytesToHex(EMPTY_MERKLE_ROOT);

const DEFAULT_ARCHIVE_LIMITS: ArchiveLimits = Object.freeze({
	maxSegmentBytes: 16 * 1024 * 1024,
	chunkBytes: 65_536,
	maxChunks: 256,
	maxRecordsPerSegment: 65_536,
	maxSegments: 65_536,
});

function requireValid(condition: unknown, reason: string): asserts condition {
	if (!condition) throw new TypeError(reason);
}

function decodeRecord(bytes: Uint8Array, name: string): Record<string, unknown> {
	const value = decodeCanonical(bytes);
	requireValid(
		typeof value === "object" && value !== null && !Array.isArray(value) && !(value instanceof Uint8Array),
		`${name} is not a canonical record`
	);
	const record = value as Record<string, unknown>;
	requireValid(compareBytes(encodeCanonical(record), bytes) === 0, `${name} is not canonical`);
	return record;
}

function domainDigest(domain: string, bytes: Uint8Array): string {
	return bytesToHex(hashDomain(domain, bytes));
}

/** What one closed epoch commits to. `aclDigest` is the ACL that governed the closed epoch, not its successor's. */
export interface ClosedRoomEpoch {
	readonly objectId: string;
	readonly epoch: number;
	readonly cutDigest: string;
	readonly aclDigest: string;
	readonly archiveIndexRoot: string;
	readonly archiveIndexSize: number;
}

/** The part of a `V3RoomSession.exportCreatorSuccessor()` offer that describes the close. */
export interface RoomSuccessorOffer {
	readonly exactCanonicalCutValueBytes: Uint8Array;
	readonly exactCanonicalTrustStateRecordBytes: Uint8Array;
}

/** The part of a `V3RoomSession.readArchiveManifest()` result that identifies an archive index. */
export interface RoomArchiveManifest {
	readonly objectId: string;
	readonly archiveRootDigest: string;
	readonly archiveIndexSize: number;
}

/** Checks a Cut's archive append against the Cut and the anchor it closes, and returns the size it certifies. */
function certifiedAppendSize(cut: Record<string, unknown>, anchor: Record<string, unknown>): number {
	const append = cut.archiveAppend as Record<string, unknown>;
	const reason = "archive append does not belong to the cut";
	requireValid(typeof append === "object" && append !== null && Array.isArray(append.segments), reason);
	const { previousIndexSize, indexSize, segments } = append;
	requireValid(
		append.kind === "closed-epoch-archive-append" &&
			append.version === 1 &&
			append.objectId === cut.objectId &&
			append.sourceEpoch === cut.epoch &&
			append.sourceAnchorDigest === cut.previousAnchor &&
			append.sourceCloseSetRoot === cut.closeSetRoot &&
			append.sourceHistoryRoot === cut.historyRoot &&
			append.previousHistorySize === cut.previousHistorySize &&
			append.historySize === cut.historySize &&
			append.previousArchiveIndexRoot === anchor.archiveIndexRoot &&
			append.targetArchiveIndexRoot === cut.archiveIndexRoot,
		reason
	);
	requireValid(
		isSize(previousIndexSize) &&
			(previousIndexSize === 0) === (anchor.archiveIndexRoot === EMPTY_ROOT) &&
			segments.length > 0 &&
			indexSize === previousIndexSize + segments.length,
		reason
	);
	return indexSize;
}

/** State digest the successor of a Cut opens with. A forward promotion continues from its own source. */
function effectiveStateDigest(cut: Record<string, unknown>): unknown {
	if (!Object.hasOwn(cut, "forwardPromotion")) return cut.stateDigest;
	return (cut.forwardPromotion as { source?: { stateDigest?: unknown } } | null)?.source?.stateDigest;
}

/**
 * Reads the closed epoch out of a room's successor offer, and checks that the Cut, the anchor it closes, the successor
 * anchor and the trust record form one link.
 * @param input - The offer, the closed epoch's anchor preimage, and the size of the archive index the Cut certifies
 * (`readArchiveManifest().archiveIndexSize`; 0 for a room without an archive). A Cut that appended to the archive
 * certifies that size itself. One that did not certifies only the root, so a non-empty index then also needs the
 * `archiveManifest` the size was read from.
 * @returns The closed epoch's metadata, ready for the mint functions below.
 * @throws {TypeError} When the parts do not belong to one close.
 */
export function readClosedRoomEpoch(input: {
	readonly offer: RoomSuccessorOffer;
	readonly exactCanonicalClosedAnchorPreimageBytes: Uint8Array;
	readonly archiveIndexSize: number;
	readonly archiveManifest?: RoomArchiveManifest;
}): ClosedRoomEpoch {
	const { offer, exactCanonicalClosedAnchorPreimageBytes: anchorBytes, archiveIndexSize, archiveManifest } = input;
	const cut = decodeRecord(offer.exactCanonicalCutValueBytes, "cut");
	const anchor = decodeRecord(anchorBytes, "closed anchor");
	const trust = decodeRecord(offer.exactCanonicalTrustStateRecordBytes, "trust state");
	const successorBytes = trust.exactCanonicalCurrentAnchorPreimageBytes;
	requireValid(successorBytes instanceof Uint8Array, "trust state has no anchor preimage");
	const successor = decodeRecord(successorBytes, "successor anchor");
	const cutDigest = domainDigest(HARD_EPOCH_CUT_DOMAIN, offer.exactCanonicalCutValueBytes);
	const closedAnchorDigest = domainDigest(EPOCH_ANCHOR_DOMAIN, anchorBytes);
	const { objectId, epoch, aclDigest } = anchor;

	requireValid(
		cut.kind === "drp-hard-epoch-cut" && anchor.kind === "drp-epoch-anchor" && successor.kind === "drp-epoch-anchor",
		"unexpected close record kind"
	);
	requireValid(
		typeof objectId === "string" && cut.objectId === objectId && successor.objectId === objectId,
		"close records name different rooms"
	);
	requireValid(
		typeof epoch === "number" && cut.epoch === epoch && successor.epoch === epoch + 1,
		"close records name different epochs"
	);
	requireValid(
		cut.previousAnchor === closedAnchorDigest && successor.previousAnchor === closedAnchorDigest,
		"cut does not close the given anchor"
	);
	requireValid(
		successor.cutDigest === cutDigest &&
			successor.aclDigest === cut.aclDigest &&
			successor.archiveIndexRoot === cut.archiveIndexRoot,
		"successor anchor does not commit to the cut"
	);
	requireValid(
		cut.previousCutDigest === anchor.cutDigest &&
			cut.previousHistoryRoot === anchor.historyRoot &&
			cut.previousHistorySize === anchor.historySize &&
			isSize(cut.previousHistorySize) &&
			isSize(cut.closeSetCount) &&
			cut.closeSetCount > 0 &&
			cut.historySize === cut.previousHistorySize + cut.closeSetCount,
		"cut does not continue the closed epoch's history"
	);
	// The protocol's own successor equation: every anchor field follows from the closed anchor and the Cut.
	const expectedSuccessor = creatorSuccessorAnchorFields({
		currentAnchor: anchor,
		cut,
		cutDigest,
		successorEpoch: epoch + 1,
		effectiveStateDigest: effectiveStateDigest(cut),
	});
	for (const [field, value] of Object.entries(expectedSuccessor)) {
		requireValid(successor[field] === value, `successor anchor contradicts the close: ${field}`);
	}
	requireValid(
		Object.keys(successor).length === Object.keys(expectedSuccessor).length,
		"successor anchor has unknown fields"
	);
	requireValid(
		trust.kind === "drp-anchor-trust-state" &&
			trust.version === 1 &&
			trust.objectId === objectId &&
			trust.currentEpoch === epoch + 1 &&
			trust.currentAnchorDigest === domainDigest(EPOCH_ANCHOR_DOMAIN, successorBytes) &&
			isDigestHex(trust.genesisAnchorDigest) &&
			(epoch !== 0 || trust.genesisAnchorDigest === closedAnchorDigest),
		"trust state does not describe the successor anchor"
	);

	requireValid(isDigestHex(aclDigest) && isDigestHex(cut.archiveIndexRoot), "invalid close digest");
	const closed = { objectId, epoch, cutDigest, aclDigest, archiveIndexRoot: cut.archiveIndexRoot, archiveIndexSize };
	requireValid(archiveSizeMatchesRoot(closed), "archive index size does not match its root");
	if (Object.hasOwn(cut, "archiveAppend")) {
		requireValid(
			certifiedAppendSize(cut, anchor) === archiveIndexSize,
			"archive index size is not the one the cut certifies"
		);
	} else {
		requireValid(cut.archiveIndexRoot === anchor.archiveIndexRoot, "archive index changed without an append");
		requireValid(
			archiveIndexSize === 0 || archiveManifest !== undefined,
			"archive manifest is required: the cut does not certify the index size"
		);
	}
	requireValid(
		archiveManifest === undefined ||
			(archiveManifest.objectId === objectId &&
				archiveManifest.archiveRootDigest === cut.archiveIndexRoot &&
				archiveManifest.archiveIndexSize === archiveIndexSize),
		"archive manifest describes another index"
	);
	return closed;
}

function isSize(value: unknown): value is number {
	return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

// The size of a non-empty index is not derivable from its root; only emptiness can be checked here.
function archiveSizeMatchesRoot({ archiveIndexRoot, archiveIndexSize }: ClosedRoomEpoch): boolean {
	return isSize(archiveIndexSize) && (archiveIndexSize === 0) === (archiveIndexRoot === EMPTY_ROOT);
}

export interface MintEpochSealFromRoomCloseInput extends ClosedRoomEpoch {
	/** Chain of the signing authority. The set in force at `epoch` must reach its quorum in `signers`. */
	readonly authorityChain: AuthorityChain;
	readonly signers: readonly SignerKeyMaterial[];
}

/**
 * Seals a closed room epoch under the authority its chain puts in force at that epoch.
 * @param input - Closed epoch metadata, authority chain and quorum keys.
 * @returns A seal that verifies against the chain's own pin.
 * @throws {TypeError} When the metadata, the chain or the quorum is invalid.
 */
export function mintEpochSealFromRoomClose(input: MintEpochSealFromRoomCloseInput): EpochSealCert {
	const { authorityChain, signers, objectId, epoch, cutDigest, aclDigest, archiveIndexRoot, archiveIndexSize } = input;
	requireValid(authorityChain.pin.objectId === objectId, "authority chain belongs to another object");
	requireValid(archiveSizeMatchesRoot(input), "archive index size does not match its root");
	const active = verifyAuthorityChain(authorityChain, authorityChain.pin, epoch);
	if (!active.ok) throw new TypeError(`invalid authority chain: ${active.reason}`);
	const seal = mintEpochSealCert({
		objectId,
		epoch,
		cutDigest,
		aclDigest,
		archiveIndexRoot,
		archiveIndexSize,
		authorityEpoch: active.state.authorityEpoch,
		authority: active.state.authority,
		signers,
	});
	const verified = verifyEpochSealCert(seal, authorityChain, authorityChain.pin);
	if (!verified.ok) throw new TypeError(`minted seal does not verify: ${verified.reason}`);
	return verified.cert;
}

export interface MintGuildCertFromRoomCloseInput extends MintEpochSealFromRoomCloseInput {
	/** The closed epoch's ACL, exactly as the room latched it. */
	readonly exactCanonicalLatchedAclBytes: Uint8Array;
}

/**
 * Certifies the ACL a guild room latched for the epoch it closed.
 * @param input - Closed epoch metadata, authority, and the ACL bytes the epoch's anchor commits to.
 * @returns A verified guild certificate that carries those exact ACL bytes.
 * @throws {TypeError} When the ACL is not the one the epoch committed to, or minting fails.
 */
export function mintGuildCertFromRoomClose(input: MintGuildCertFromRoomCloseInput): GuildStateCert {
	const acl = decodeCanonical(input.exactCanonicalLatchedAclBytes) as LatchedAclSnapshot;
	const cert = mintGuildStateCert({
		guildObjectId: input.objectId,
		guildEpoch: input.epoch,
		acl,
		sealCert: mintEpochSealFromRoomClose(input),
		authorityChain: input.authorityChain,
	});
	requireValid(
		compareBytes(cert.exactCanonicalAclBytes, input.exactCanonicalLatchedAclBytes) === 0,
		"latched ACL bytes are not canonical"
	);
	return cert;
}

export interface ArchiveEpochAndUpgradeInput {
	/** Live certificate of a reserve in the epoch to archive. */
	readonly liveCert: TransferCert;
	/**
	 * Anchor preimage of the epoch to archive. Its history and archive roots must match the two inputs below. The seal
	 * does not name the anchor, so it must be either `encodeSealedEpochAnchor` of this seal or `trustedAnchorDigest`.
	 */
	readonly exactCanonicalEpochAnchorPreimageBytes: Uint8Array;
	/**
	 * Digest of that anchor from an independent, authenticated source, such as the room's own trust record. Required for
	 * a room's anchor, and once an epoch has been archived: the previous anchor does not follow from the seal then.
	 */
	readonly trustedAnchorDigest?: string;
	/** Every reserve operation of the epoch, in the order its op Merkle tree was built. */
	readonly transferRecords: readonly Uint8Array[];
	/** The later epoch whose seal certifies the new archive root. Archive root and size are filled in here. */
	readonly successor: Pick<ClosedRoomEpoch, "epoch" | "cutDigest" | "aclDigest">;
	/** Must contain every handoff of the certificate's chain, and may add ones that came after its seal. */
	readonly authorityChain: AuthorityChain;
	readonly signers: readonly SignerKeyMaterial[];
	/** Signs the archived records. The first of `signers` when left out. */
	readonly archiveWriter?: SignerKeyMaterial;
	/** History accumulator before this epoch; empty when left out. */
	readonly previousHistorySnapshot?: AccumulatorSnapshot;
	/**
	 * All index entries archived so far, oldest first, starting with those the seal commits to. Leaving them out claims
	 * that nothing was archived yet. The seal can only refute that if entries existed when it was made.
	 */
	readonly previousIndexEntries?: readonly Uint8Array[];
	readonly limits?: ArchiveLimits;
}

export interface ArchivedEpochTransfer {
	readonly archivedCert: TransferCert;
	/** Segment that holds the epoch's closing cut record; the archived certificate carries it as evidence. */
	readonly archiveSegment: ArchiveSegment;
	readonly archiveIndexRoot: string;
	readonly archiveIndexSize: number;
	readonly archiveRootSealCert: EpochSealCert;
	/** Segments this epoch added to the index. */
	readonly segments: readonly ArchiveSegment[];
	/** Complete index after the append, oldest first. Pass it back as `previousIndexEntries`. */
	readonly indexEntries: readonly Uint8Array[];
	/** Pass it back as `previousHistorySnapshot`. */
	readonly historySnapshot: AccumulatorSnapshot;
	/** For `deriveClosedEpochArchiveAppend`, which plans the write into an `ArchiveStorage`. */
	readonly closedArchive: ClosedEpochArchive;
	readonly limits: ArchiveLimits;
}

interface ClosedGraph {
	readonly vertices: ReadonlyMap<string, EpochVertex>;
	readonly sourceRecords: readonly ClosedArchiveSourceRecord[];
	readonly frontier: string;
}

function closedTransferGraph(
	objectId: string,
	epoch: number,
	anchor: string,
	operations: readonly Record<string, unknown>[],
	writer: SignerKeyMaterial
): ClosedGraph {
	const vertices = new Map<string, EpochVertex>([
		[anchor, { kind: "drp-epoch-anchor", objectId, epoch, hash: anchor, dependencies: [] }],
	]);
	const sourceRecords: ClosedArchiveSourceRecord[] = [];
	let previous = anchor;
	for (const [i, operation] of operations.entries()) {
		const context = { kind: "drp-vertex" as const, objectId, epoch, anchor, dependencies: [previous], operation };
		const exactCanonicalPreimageBytes = vertexCanonicalBytes({
			...context,
			protocolMajor: 3,
			author: writer.signerId,
			authorSequence: i,
			logicalTime: i + 1,
		});
		const digest = digestReceivedVertexPreimage(exactCanonicalPreimageBytes);
		const vertexDigest = bytesToHex(digest);
		vertices.set(vertexDigest, { ...context, hash: vertexDigest });
		sourceRecords.push({
			vertexDigest,
			exactCanonicalPreimageBytes,
			detachedSignature: ed25519.sign(digest, writer.secretKey),
		});
		previous = vertexDigest;
	}
	return { vertices, sourceRecords, frontier: previous };
}

/**
 * The epoch anchor of an object whose first archived epoch is the one `sealCert` closes. Every field follows from the
 * verified seal, the sealed operation root, the pin and the archive limits, so there is exactly one such anchor.
 * `PlayerInventoryObject.archiveEpoch` archives its first epoch under the same bytes.
 * @param input - Seal and operation root of the epoch, the object's pin, and the limits it is archived with.
 * @returns The canonical anchor preimage.
 */
export function encodeSealedEpochAnchor(input: {
	readonly sealCert: EpochSealCert;
	readonly opMerkleRoot: string;
	readonly pin: ObjectTrustPin;
	readonly limits?: ArchiveLimits;
}): Uint8Array {
	const { objectId, epoch, aclDigest, cutDigest, authorityDigest } = input.sealCert;
	return encodeCanonical({
		kind: "drp-epoch-anchor",
		protocolMajor: 3,
		objectId,
		epoch,
		aclDigest,
		archiveIndexRoot: EMPTY_ROOT,
		blueprintDigest: canonicalDomainHashHex("ts-drp/inventory-blueprint/v1", { namespace: "player-inventory" }),
		cryptoSuiteId: "ed25519-sha256-v3",
		cutDigest,
		historyRoot: EMPTY_ROOT,
		historySize: 0,
		parametersDigest: canonicalDomainHashHex("ts-drp/inventory-archive-parameters/v1", copyLimits(input.limits)),
		previousAnchor: canonicalDomainHashHex("ts-drp/inventory-genesis/v1", input.pin),
		profileDigest: canonicalDomainHashHex("ts-drp/inventory-profile/v1", { authorityDigest }),
		signerSetDigest: authorityDigest,
		stateDigest: input.opMerkleRoot,
	});
}

function copyLimits(limits: ArchiveLimits = DEFAULT_ARCHIVE_LIMITS): ArchiveLimits {
	const { maxSegmentBytes, chunkBytes, maxChunks, maxRecordsPerSegment, maxSegments } = limits;
	return { maxSegmentBytes, chunkBytes, maxChunks, maxRecordsPerSegment, maxSegments };
}

function copySigner({ signerId, secretKey }: SignerKeyMaterial): SignerKeyMaterial {
	return { signerId, secretKey: Uint8Array.from(secretKey) };
}

/** Detaches every input from the caller, so that nothing can change between a check and the signature it allows. */
function snapshotArchiveInput(input: ArchiveEpochAndUpgradeInput): Required<
	Omit<ArchiveEpochAndUpgradeInput, "archiveWriter" | "trustedAnchorDigest">
> & {
	readonly archiveWriter: SignerKeyMaterial | undefined;
	readonly trustedAnchorDigest: string | undefined;
} {
	const { epoch, cutDigest, aclDigest } = input.successor;
	const signers = input.signers.map(copySigner);
	return {
		liveCert: deepCloneCanonical(input.liveCert),
		exactCanonicalEpochAnchorPreimageBytes: Uint8Array.from(input.exactCanonicalEpochAnchorPreimageBytes),
		trustedAnchorDigest: input.trustedAnchorDigest,
		transferRecords: input.transferRecords.map((record) => Uint8Array.from(record)),
		successor: { epoch, cutDigest, aclDigest },
		authorityChain: deepCloneCanonical(input.authorityChain),
		signers,
		archiveWriter: input.archiveWriter === undefined ? signers[0] : copySigner(input.archiveWriter),
		previousHistorySnapshot: (input.previousHistorySnapshot === undefined
			? new CompactMerkleAccumulator()
			: CompactMerkleAccumulator.fromSnapshot(input.previousHistorySnapshot)
		).snapshot(),
		previousIndexEntries: (input.previousIndexEntries ?? []).map((entry) => Uint8Array.from(entry)),
		limits: copyLimits(input.limits),
	};
}

async function archiveIndexOf(entries: readonly Uint8Array[]): Promise<CompactMerkleAccumulator> {
	const index = new CompactMerkleAccumulator();
	await index.appendMany(entries);
	return index;
}

/**
 * Archives a closed epoch's reserve log with its closing cut record, certifies the new archive root in a later epoch,
 * and turns a live transfer certificate into one that verifies from the archive alone.
 *
 * Every input is copied before the first asynchronous step and checked against the certificate's own seal before
 * anything is signed, so a wrong or reordered reserve log, a rolled-back authority chain, another archive index or a
 * made-up anchor is refused. Persist `segments` before pruning the live epoch, and do not prune it at all while a
 * reserve in it is unreconciled.
 * @param input - The live certificate, the epoch's anchor and reserve log, the certifying epoch, and signing keys.
 * @returns The archived certificate and everything needed to store the archive and to append the next epoch.
 * @throws {TypeError} When the inputs do not describe the epoch the certificate was sealed in.
 */
export async function archiveEpochAndUpgradeTransferCert(
	input: ArchiveEpochAndUpgradeInput
): Promise<ArchivedEpochTransfer> {
	const {
		authorityChain,
		signers,
		successor,
		limits,
		trustedAnchorDigest,
		previousHistorySnapshot,
		archiveWriter: writer,
		previousIndexEntries: previousEntries,
		exactCanonicalEpochAnchorPreimageBytes: anchorBytes,
		...snapshot
	} = snapshotArchiveInput(input);
	const { pin } = authorityChain;
	requireValid(snapshot.liveCert.cutProof.mode === "live", "expected a live transfer certificate");
	const verified = verifyTransferCert(snapshot.liveCert, pin);
	if (!verified.ok) throw new TypeError(`live certificate does not verify: ${verified.reason}`);
	const { cert: liveCert } = verified;
	const { srcObjectId: objectId, epoch, sealCert, cutProof } = liveCert;
	requireValid(cutProof.mode === "live", "expected a live transfer certificate");
	// For the last possible epoch, no handoff may be missing. A shorter chain would hand the seal to a retired authority.
	const chainError = verifyObservedAuthorityHandoffs(
		authorityChain,
		extractObservedAuthorityHandoffs(liveCert.authorityChain),
		Number.MAX_SAFE_INTEGER
	);
	if (chainError !== null) throw new TypeError(`authority chain does not extend the certificate's: ${chainError}`);
	requireValid(successor.epoch > epoch, "archive root must be sealed in a later epoch");
	requireValid(writer, "archive writer is missing");

	const ops = await buildEpochOpMerkleTree(snapshot.transferRecords);
	const transferRecords = ops.tree.inputs;
	requireValid(
		ops.rootHex === cutProof.opMerkleRoot &&
			computeTransferCutDigest(objectId, epoch, ops.rootHex, sealCert.aclDigest, transferRecords.length) ===
				sealCert.cutDigest,
		"transfer records are not the sealed reserve log"
	);
	const leaf = encodeTransferOpLeaf(liveCert);
	requireValid(
		transferRecords.some((record) => compareBytes(record, leaf) === 0),
		"certified reserve is missing from the transfer records"
	);

	const anchor = decodeRecord(anchorBytes, "epoch anchor");
	const anchorDigest = domainDigest(EPOCH_ANCHOR_DOMAIN, anchorBytes);
	const history = CompactMerkleAccumulator.fromSnapshot(previousHistorySnapshot);
	const index = await archiveIndexOf(previousEntries);
	const previousRoot = bytesToHex(index.root());
	const sealedEntries = previousEntries.slice(0, sealCert.archiveIndexSize);
	requireValid(
		sealedEntries.length === sealCert.archiveIndexSize &&
			bytesToHex((await archiveIndexOf(sealedEntries)).root()) === sealCert.archiveIndexRoot,
		"previous index entries do not extend the sealed archive index"
	);
	requireValid(
		anchor.kind === "drp-epoch-anchor" && anchor.objectId === objectId && anchor.epoch === epoch,
		"anchor belongs to another epoch"
	);
	requireValid(
		anchor.aclDigest === sealCert.aclDigest &&
			anchor.archiveIndexRoot === previousRoot &&
			anchor.historyRoot === bytesToHex(history.root()) &&
			anchor.historySize === history.size,
		"anchor does not commit to the given history and archive index"
	);
	if (trustedAnchorDigest !== undefined) {
		requireValid(anchorDigest === trustedAnchorDigest, "anchor is not the trusted one");
	} else {
		requireValid(previousEntries.length === 0, "a later archived epoch needs a trusted anchor digest");
		const derived = encodeSealedEpochAnchor({ sealCert, opMerkleRoot: ops.rootHex, pin, limits });
		requireValid(compareBytes(anchorBytes, derived) === 0, "anchor does not follow from the seal");
	}

	const operations = [
		...transferRecords.map((record) => decodeRecord(record, "transfer record")),
		transferCutRecord(sealCert.cutDigest, transferRecords.length),
	];
	const graph = closedTransferGraph(objectId, epoch, anchorDigest, operations, writer);
	const close = {
		exactCanonicalEpochAnchorPreimageBytes: anchorBytes,
		vertices: graph.vertices,
		frontier: [graph.frontier],
		authenticatedCanonicalPreimageByteLengths: new Map(
			graph.sourceRecords.map((record) => [record.vertexDigest, record.exactCanonicalPreimageBytes.byteLength])
		),
		previousHistorySnapshot,
		maxEpochVertices: graph.vertices.size,
		maxEpochBytes: graph.sourceRecords.reduce((sum, r) => sum + r.exactCanonicalPreimageBytes.byteLength, 0),
	};
	const closedArchive = await produceClosedEpochArchive({ close, sourceRecords: graph.sourceRecords, limits });
	const { historySnapshot } = await deriveCloseSetHistoryCommitment(close);
	const { segments } = closedArchive;
	const lastEntry = previousEntries.at(-1);
	const appended = await appendArchiveIndex({
		objectId,
		expectedPreviousRoot: previousRoot,
		previousSnapshot: index.snapshot(),
		previousEndOrdinal: history.size - 1,
		...(lastEntry === undefined
			? {}
			: {
					previousLastEntry: {
						exactCanonicalEntryBytes: lastEntry,
						proof: inclusionProof(await buildMerkleTree(previousEntries), previousEntries.length - 1),
					},
				}),
		segments,
		limits,
	});
	const indexEntries = [...previousEntries, ...segments.map((segment) => segment.exactCanonicalIndexEntryBytes)];
	const indexTree = await buildMerkleTree(indexEntries);
	requireValid(bytesToHex(indexTree.root) === appended.root, "archive index root mismatch");
	// The cut record is the epoch's last operation, so it is in the last segment.
	const archiveSegment = segments.at(-1);
	requireValid(archiveSegment, "closed epoch produced no archive segment");

	const archiveRootSealCert = mintEpochSealFromRoomClose({
		...successor,
		objectId,
		archiveIndexRoot: appended.root,
		archiveIndexSize: indexEntries.length,
		authorityChain,
		signers,
	});
	const archivedCert = upgradeTransferCertToArchived(liveCert, {
		exactCanonicalArchiveIndexEntryBytes: archiveSegment.exactCanonicalIndexEntryBytes,
		archiveIndexInclusionProof: inclusionProof(indexTree, indexEntries.length - 1),
		archiveRootSealCert,
		archiveSegment: {
			exactCanonicalDescriptorBytes: archiveSegment.exactCanonicalDescriptorBytes,
			chunks: archiveSegment.chunks,
		},
		authorityChain,
	});
	return {
		archivedCert,
		archiveSegment,
		archiveIndexRoot: appended.root,
		archiveIndexSize: indexEntries.length,
		archiveRootSealCert,
		segments,
		indexEntries,
		historySnapshot,
		closedArchive,
		limits,
	};
}
