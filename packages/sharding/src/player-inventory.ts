import { ed25519 } from "@noble/curves/ed25519.js";
import { compareBytes, decodeCanonical, deepCloneCanonical, encodeCanonical, hashDomain } from "@ts-drp/canonical";
import {
	type AccumulatorSnapshot,
	appendArchiveIndex,
	buildMerkleTree,
	type ClosedArchiveSourceRecord,
	CompactMerkleAccumulator,
	deriveCloseSetHistoryCommitment,
	type EpochVertex,
	inclusionProof,
	type InclusionProof,
	produceClosedEpochArchive,
} from "@ts-drp/compaction";
import {
	createOutcomeCommitOperation,
	type OutcomeCommitOperation,
	prepareOutcomeIntent,
	verifyOutcomeCommitOperation,
} from "@ts-drp/outcome-commit";
import {
	digestReceivedVertexPreimage,
	vertexCanonicalBytes,
} from "@ts-drp/protocol-v3/internal/received-vertex-authentication";

import {
	createObjectTrustPin,
	deriveCreatorBoundObjectId,
	extractObservedAuthorityHandoffs,
	mergeObservedAuthorityHandoffs,
	mintAuthorityHandoffLink,
	mintEpochSealCert,
	type SignerKeyMaterial,
	verifyAuthorityChain,
	verifyEpochSealCert,
} from "./authority-chain.js";
import {
	bytesToHex,
	canonicalDomainHashHex as digest,
	isDigestHex,
	isValidIdentifier,
	isValidObjectId,
	signDomainPayload,
	verifyQuorumSignatures,
} from "./crypto.js";
import {
	buildEpochOpMerkleTree,
	computeReservationDigest,
	computeTransferCutDigest,
	encodeTransferOpLeaf,
	mintLiveTransferCert,
	type TransferArchiveEvidence,
	transferCutRecord,
	upgradeTransferCertToArchived,
	validateTransferReservation,
	verifyTransferCert,
} from "./transfer-cert.js";
import {
	type AuthorityChain,
	type AuthoritySet,
	type DestinationNonRedemptionAttestation,
	type DestinationRedemptionReceipt,
	SHARDING_DOMAINS as domains,
	type EpochSealCert,
	type ObjectTrustPin,
	type ObservedAuthorityHandoff,
	type SagaReservationRecord,
	type TransferCert,
	type TransferCertVerifyResult,
	type TransferReservation,
	type VerifiedAuthorityState,
} from "./types.js";

const namespace = "player-inventory";
const assetDomain = "ts-drp/inventory-asset/v1";
const aclDomain = "ts-drp/inventory-acl/v1";
const checkpointDomain = "ts-drp/inventory-checkpoint/v1";

export interface InventoryAsset {
	readonly assetId: string;
	readonly kind: string;
	readonly quantity: number;
	readonly ownerId: string;
	readonly originObjectId: string;
	readonly metadataDigest: string;
}

type Keys = readonly SignerKeyMaterial[];
type Pair<T> = readonly [T, T];
type Decision = DestinationRedemptionReceipt | DestinationNonRedemptionAttestation;

export interface InventoryTradeTerms {
	readonly tradeId: string;
	readonly offers: Pair<{ readonly assetId: string; readonly nonce: string }>;
	readonly ttlEpochs: number;
}

interface Escrow {
	record: SagaReservationRecord;
	asset: InventoryAsset;
	destination: ObjectTrustPin;
	tradeId: string | null;
	intentDigest: string | null;
	proof?: InclusionProof;
	settlement?: Decision;
}

type Cut = {
	seal: EpochSealCert;
	root: string;
} & ({ log: readonly Uint8Array[]; archive?: never } | { archive: TransferArchiveEvidence });

interface InventoryState {
	playerId: string;
	chain: AuthorityChain;
	epoch: number;
	issued: string[];
	assetDigests: [string, string][];
	active: InventoryAsset[];
	escrows: Escrow[];
	spentNonces: string[];
	trades: { tradeId: string; intentDigest: string }[];
	redeemedNonces: DestinationRedemptionReceipt[];
	abortedNonces: DestinationNonRedemptionAttestation[];
	cuts: Cut[];
	archiveEntries: Uint8Array[];
	history: AccumulatorSnapshot;
	previousAnchor: string;
	pruned: { nonce: string; finalizedAssetId: string | null }[];
	observedPeerHandoffs: Map<string, readonly ObservedAuthorityHandoff[]>;
	peerChains: Map<string, AuthorityChain>;
}

function requireValid(condition: unknown, reason: string): asserts condition {
	if (!condition) throw new Error(reason);
}

function inventoryOwner(pin: ObjectTrustPin): string {
	const owner = pin.creatorBoundSalt;
	requireValid(
		pin.creatorBoundNamespace === namespace && isValidIdentifier(owner) && pin.genesisEpoch === 0,
		"invalid inventory pin"
	);
	createObjectTrustPin(pin);
	return owner;
}

function validateAsset(asset: InventoryAsset, owner: string): void {
	requireValid(
		isValidIdentifier(asset.assetId) &&
			isValidIdentifier(asset.kind) &&
			Number.isSafeInteger(asset.quantity) &&
			asset.quantity > 0 &&
			asset.ownerId === owner &&
			isValidObjectId(asset.originObjectId) &&
			isDigestHex(asset.metadataDigest),
		"invalid inventory asset"
	);
}

function validateReservation(r: TransferReservation): void {
	requireValid(validateTransferReservation(r) === null && isDigestHex(r.metadataDigest), "invalid reservation");
}

function observe(state: InventoryState, chain: AuthorityChain): void {
	const id = chain.pin.objectId;
	const previous = state.observedPeerHandoffs.get(id) ?? [];
	const merged = mergeObservedAuthorityHandoffs(previous, chain);
	if (merged.length > previous.length) {
		state.observedPeerHandoffs.set(id, merged);
		state.peerChains.set(id, chain);
	}
}

function authority(state: InventoryState): VerifiedAuthorityState {
	const result = verifyAuthorityChain(state.chain, state.chain.pin, state.epoch);
	if (!result.ok) throw new Error(result.reason);
	return result.state;
}

function operationRef(epoch: number, reservationDigest: string, intentDigest: string | null): string {
	return digest(domains.transferOpLeaf, { epoch, reservationDigest, intentDigest });
}

function transferOp({ record }: Escrow): Parameters<typeof encodeTransferOpLeaf>[0] {
	const { reservation, opRef, reserveEpoch: epoch } = record;
	return { srcObjectId: reservation.srcObjectId, epoch, opRef, reservation };
}

/** S2 authenticates the reservation and opRef. These detached values open their commitments. */
export interface InventoryTransferCert extends TransferCert {
	readonly asset: InventoryAsset;
	readonly intentDigest: string | null;
}

function validateCommitments(
	record: Pick<TransferCert, "reservation" | "reservationDigest" | "opRef" | "epoch">,
	owner: string,
	asset: InventoryAsset,
	intentDigest: string | null
): void {
	const { reservation: r, reservationDigest, opRef, epoch } = record;
	validateAsset(asset, owner);
	requireValid(
		r.owner === owner &&
			r.assetId === asset.assetId &&
			digest(assetDomain, asset) === r.metadataDigest &&
			(intentDigest === null || isDigestHex(intentDigest)) &&
			opRef === operationRef(epoch, reservationDigest, intentDigest),
		"invalid inventory transfer commitment"
	);
}

export function verifyInventoryTransferCert(
	cert: TransferCert,
	expectedPin: ObjectTrustPin,
	options?: Parameters<typeof verifyTransferCert>[2]
): TransferCertVerifyResult {
	try {
		const { asset, intentDigest } = deepCloneCanonical(cert) as InventoryTransferCert;
		const result = verifyTransferCert(cert, expectedPin, options);
		if (!result.ok) return result;
		validateCommitments(result.cert, inventoryOwner(expectedPin), asset, intentDigest);
		const verified: InventoryTransferCert = { ...result.cert, asset, intentDigest };
		return { ...result, cert: verified };
	} catch (error) {
		return { ok: false, reason: error instanceof Error ? error.message : "invalid transfer certificate" };
	}
}

function reserve(
	state: InventoryState,
	assetId: string,
	destination: ObjectTrustPin,
	nonce: string,
	ttlEpochs: number,
	tradeId: string | null = null,
	intentDigest: string | null = null
): SagaReservationRecord {
	const recipient = inventoryOwner(destination);
	requireValid(!state.spentNonces.includes(nonce), "nonce already used");
	const asset = state.active.find((item) => item.assetId === assetId);
	requireValid(asset, "asset is not spendable");
	const reservation: TransferReservation = {
		assetId,
		srcObjectId: state.chain.pin.objectId,
		dstObjectId: destination.objectId,
		owner: state.playerId,
		recipient,
		nonce,
		ttlEpochs,
		metadataDigest: digest(assetDomain, asset),
	};
	validateReservation(reservation);
	const expiryEpoch = state.epoch + ttlEpochs;
	requireValid(Number.isSafeInteger(expiryEpoch), "invalid expiry");
	const reservationDigest = computeReservationDigest(reservation);
	const record: SagaReservationRecord = {
		reservation,
		reservationDigest,
		reserveEpoch: state.epoch,
		expiryEpoch,
		phase: "reserved",
		opRef: operationRef(state.epoch, reservationDigest, intentDigest),
	};
	state.active.splice(state.active.indexOf(asset), 1);
	state.escrows.push({ record, asset, destination, tradeId, intentDigest });
	state.spentNonces.push(nonce);
	return deepCloneCanonical(record);
}

function escrowFor(state: InventoryState, nonce: string): Escrow {
	const escrow = state.escrows.find((e) => e.record.reservation.nonce === nonce);
	requireValid(escrow, "unknown or pruned reservation");
	return escrow;
}

function decisionFor(state: InventoryState, r: TransferReservation): Decision | undefined {
	const matches = (d: Decision): boolean => d.srcObjectId === r.srcObjectId && d.nonce === r.nonce;
	return state.redeemedNonces.find(matches) ?? state.abortedNonces.find(matches);
}

const redeemed = "ts-drp-saga-redemption-receipt";
const aborted = "ts-drp-saga-non-redemption";

function verifyDecision(decision: Decision, pin: ObjectTrustPin, observed?: readonly ObservedAuthorityHandoff[]): void {
	const { signatures, dstAuthorityChain, ...payload } = decision;
	const verified = verifyAuthorityChain(dstAuthorityChain, pin, payload.dstEpoch, observed);
	if (!verified.ok) throw new Error(verified.reason);
	requireValid(
		isValidIdentifier(payload.nonce) &&
			isValidIdentifier(payload.assetId) &&
			isValidObjectId(payload.srcObjectId) &&
			payload.srcObjectId !== pin.objectId &&
			isDigestHex(payload.reservationDigest) &&
			payload.authorityEpoch === verified.state.authorityEpoch &&
			payload.authorityDigest === verified.state.authorityDigest &&
			payload.dstObjectId === pin.objectId &&
			payload.version === 1 &&
			(payload.kind === redeemed || payload.kind === aborted),
		"invalid destination authority"
	);
	const check = verifyQuorumSignatures(
		payload.kind === redeemed ? domains.sagaFinalize : domains.sagaNonRedemption,
		payload,
		signatures,
		verified.state.authority
	);
	if (!check.ok) throw new Error(check.reason);
}

// A destination makes exactly one durable decision for (source, nonce), independent of either clock.
function decide(state: InventoryState, r: TransferReservation, keys: Keys, asset?: InventoryAsset): Decision {
	validateReservation(r);
	const { srcObjectId, dstObjectId, nonce, assetId } = r;
	requireValid(dstObjectId === state.chain.pin.objectId && r.recipient === state.playerId, "wrong destination");
	const reservationDigest = computeReservationDigest(r);
	const previous = decisionFor(state, r);
	if (previous) {
		requireValid(asset ? previous.kind === redeemed : previous.kind === aborted, "redemption conflicts with tombstone");
		if (asset) {
			requireValid(previous.reservationDigest === reservationDigest, "conflicting nonce");
			return previous;
		}
		// A tombstone excludes every reservation for this nonce. Re-attest the
		// presented digest even if an unauthenticated request got there first.
	}
	const { authorityEpoch, authorityDigest } = authority(state);
	const kind = asset ? redeemed : aborted;
	const payload = {
		kind,
		version: 1,
		srcObjectId,
		dstObjectId,
		assetId,
		nonce,
		reservationDigest,
		dstEpoch: state.epoch,
		authorityEpoch,
		authorityDigest,
	} as const;
	const signatures = keys.map(({ signerId, secretKey }) => ({
		signerId,
		signature: signDomainPayload(asset ? domains.sagaFinalize : domains.sagaNonRedemption, payload, secretKey),
	}));
	const decision: Decision = { ...payload, signatures, dstAuthorityChain: state.chain };
	verifyDecision(decision, state.chain.pin);
	if (previous) return decision;
	if (decision.kind === redeemed && asset) {
		requireValid(
			!state.active.some((item) => item.assetId === assetId) &&
				!state.escrows.some((e) => e.asset.assetId === assetId && e.record.phase === "reserved"),
			"asset already present"
		);
		const acquired = { ...asset, ownerId: state.playerId };
		const commitment = digest(assetDomain, acquired);
		const known = state.assetDigests.find(([id]) => id === assetId);
		if (known) requireValid(known[1] === commitment, "changed inventory asset");
		else state.assetDigests.push([assetId, commitment]);
		state.active.push(acquired);
		state.redeemedNonces.push(decision);
	} else if (decision.kind === aborted) {
		state.abortedNonces.push(decision);
	}
	return decision;
}

function redeem(
	state: InventoryState,
	cert: TransferCert,
	pin: ObjectTrustPin,
	keys: Keys,
	expectedIntent: string | null = null
): DestinationRedemptionReceipt {
	const result = verifyInventoryTransferCert(cert, pin, {
		expectedDstObjectId: state.chain.pin.objectId,
		observedHandoffs: state.observedPeerHandoffs.get(pin.objectId),
	});
	if (!result.ok) throw new Error(result.reason);
	const { asset, intentDigest, reservation, authorityChain } = result.cert as InventoryTransferCert;
	observe(state, authorityChain);
	requireValid(intentDigest === expectedIntent, "bilateral agreement required");
	const receipt = decide(state, reservation, keys, asset);
	requireValid(receipt.kind === redeemed, "expected redemption");
	return deepCloneCanonical(receipt);
}

function attest(state: InventoryState, record: SagaReservationRecord, keys: Keys): DestinationNonRedemptionAttestation {
	requireValid(record.reservationDigest === computeReservationDigest(record.reservation), "altered reservation");
	const receipt = decide(state, record.reservation, keys);
	requireValid(receipt.kind === aborted, "expected tombstone");
	return deepCloneCanonical(receipt);
}

function reconcile(
	state: InventoryState,
	decision: Decision,
	expected: Decision["kind"],
	intent: string | null = null
): void {
	const escrow = escrowFor(state, decision.nonce);
	const { record, destination, asset } = escrow;
	requireValid(
		decision.kind === expected &&
			escrow.intentDigest === intent &&
			decision.srcObjectId === state.chain.pin.objectId &&
			decision.assetId === asset.assetId &&
			decision.reservationDigest === record.reservationDigest,
		"wrong settlement"
	);
	verifyDecision(decision, destination, state.observedPeerHandoffs.get(destination.objectId));
	observe(state, decision.dstAuthorityChain);
	const phase = decision.kind === redeemed ? "finalized" : "aborted";
	if (record.phase === phase) return;
	requireValid(record.phase === "reserved", "already reconciled");
	if (phase === "aborted") state.active.push(asset);
	escrow.record = { ...record, phase };
	escrow.settlement = decision;
}

// Module-private access lets the coordinator stage both legs without exposing a single-leg swap API.
const inventories = new WeakMap<PlayerInventoryObject, InventoryState>();
const sealing = new WeakSet<PlayerInventoryObject>();

function read(object: PlayerInventoryObject): InventoryState {
	const state = inventories.get(object);
	requireValid(state, "unknown inventory");
	return state;
}

function writable(object: PlayerInventoryObject): InventoryState {
	requireValid(!sealing.has(object), "inventory is sealing");
	return read(object);
}

const archiveLimits = {
	maxSegmentBytes: 16 * 1024 * 1024,
	chunkBytes: 65536,
	maxChunks: 256,
	maxRecordsPerSegment: 65536,
	maxSegments: 65536,
};

// The archive writer signs the ordered reserve log and its closing control record.
// The original seal authenticates the cut even when the writer is a successor.
async function archiveCut(
	state: InventoryState,
	target: Cut,
	writer: SignerKeyMaterial
): Promise<{
	entries: Uint8Array[];
	historySnapshot: AccumulatorSnapshot;
	anchor: string;
	evidence: Omit<TransferArchiveEvidence, "archiveRootSealCert" | "authorityChain">;
	root: string;
}> {
	requireValid(!target.archive, "already archived");
	const { objectId, epoch, aclDigest, cutDigest, authorityDigest } = target.seal;
	const history = CompactMerkleAccumulator.fromSnapshot(state.history);
	const index = new CompactMerkleAccumulator();
	await index.appendMany(state.archiveEntries);
	const archiveIndexRoot = bytesToHex(index.root());
	const anchorBytes = encodeCanonical({
		kind: "drp-epoch-anchor",
		protocolMajor: 3,
		objectId,
		epoch,
		aclDigest,
		archiveIndexRoot,
		blueprintDigest: digest("ts-drp/inventory-blueprint/v1", { namespace }),
		cryptoSuiteId: "ed25519-sha256-v3",
		cutDigest,
		historyRoot: bytesToHex(history.root()),
		historySize: history.size,
		parametersDigest: digest("ts-drp/inventory-archive-parameters/v1", archiveLimits),
		previousAnchor: state.previousAnchor,
		profileDigest: digest("ts-drp/inventory-profile/v1", { authorityDigest }),
		signerSetDigest: authorityDigest,
		stateDigest: target.root,
	});
	const anchor = bytesToHex(hashDomain("ts-drp/epoch-anchor/v3", anchorBytes));
	const vertices = new Map<string, EpochVertex>([
		[anchor, { kind: "drp-epoch-anchor", objectId, epoch, hash: anchor, dependencies: [] }],
	]);
	const sourceRecords: ClosedArchiveSourceRecord[] = [];
	let previous = anchor;
	const operations = [
		...target.log.map((bytes) => decodeCanonical(bytes) as Record<string, unknown>),
		transferCutRecord(cutDigest, target.log.length),
	];
	for (const [i, operation] of operations.entries()) {
		const body = {
			kind: "drp-vertex" as const,
			protocolMajor: 3,
			objectId,
			epoch,
			anchor,
			author: writer.signerId,
			authorSequence: i,
			logicalTime: i + 1,
			dependencies: [previous],
			operation,
		};
		const exactCanonicalPreimageBytes = vertexCanonicalBytes(body);
		const hash = digestReceivedVertexPreimage(exactCanonicalPreimageBytes);
		const vertexDigest = bytesToHex(hash);
		vertices.set(vertexDigest, {
			kind: body.kind,
			objectId,
			epoch,
			anchor,
			hash: vertexDigest,
			dependencies: body.dependencies,
			operation,
		});
		sourceRecords.push({
			vertexDigest,
			exactCanonicalPreimageBytes,
			detachedSignature: ed25519.sign(hash, writer.secretKey),
		});
		previous = vertexDigest;
	}
	const close = {
		exactCanonicalEpochAnchorPreimageBytes: anchorBytes,
		vertices,
		frontier: [previous],
		authenticatedCanonicalPreimageByteLengths: new Map(
			sourceRecords.map((r) => [r.vertexDigest, r.exactCanonicalPreimageBytes.byteLength])
		),
		previousHistorySnapshot: state.history,
		maxEpochVertices: vertices.size,
		maxEpochBytes: sourceRecords.reduce((n, r) => n + r.exactCanonicalPreimageBytes.length, 0),
	};
	const { segments } = await produceClosedEpochArchive({ close, sourceRecords, limits: archiveLimits });
	const { historySnapshot } = await deriveCloseSetHistoryCommitment(close);
	const previousLastEntry = index.size
		? {
				exactCanonicalEntryBytes: state.archiveEntries[index.size - 1],
				proof: inclusionProof(await buildMerkleTree(state.archiveEntries), index.size - 1),
			}
		: undefined;
	const appended = await appendArchiveIndex({
		objectId,
		expectedPreviousRoot: archiveIndexRoot,
		previousSnapshot: index.snapshot(),
		previousEndOrdinal: history.size - 1,
		...(previousLastEntry ? { previousLastEntry } : {}),
		segments,
		limits: archiveLimits,
	});
	const entries = [...state.archiveEntries, ...segments.map((segment) => segment.exactCanonicalIndexEntryBytes)];
	const tree = await buildMerkleTree(entries);
	requireValid(bytesToHex(tree.root) === appended.root, "invalid archive index");
	const last = segments[segments.length - 1];
	const evidence = {
		archiveSegment: { exactCanonicalDescriptorBytes: last.exactCanonicalDescriptorBytes, chunks: last.chunks },
		exactCanonicalArchiveIndexEntryBytes: last.exactCanonicalIndexEntryBytes,
		archiveIndexInclusionProof: inclusionProof(tree, tree.size - 1),
	};
	return { entries, historySnapshot, anchor, evidence, root: appended.root };
}

async function seal(object: PlayerInventoryObject, keys: Keys, archiveEpoch?: number): Promise<EpochSealCert> {
	const state = writable(object);
	const { epoch } = state;
	requireValid(Number.isSafeInteger(epoch + 1), "epoch exhausted");
	const target = state.cuts.find((c) => c.seal.epoch === archiveEpoch);
	if (archiveEpoch !== undefined) requireValid(target && !target.archive, "epoch is missing or archived");
	const pending = state.escrows.filter((e) => e.record.reserveEpoch === epoch);
	sealing.add(object);
	try {
		const { objectId, authorityEpoch, authority: current, authorityDigest } = authority(state);
		requireValid(keys.length >= current.quorum, "insufficient quorum");
		const archived = target && (await archiveCut(state, target, keys[0]));
		const entries = archived?.entries ?? state.archiveEntries;
		const ops = await buildEpochOpMerkleTree(pending.map((e) => encodeTransferOpLeaf(transferOp(e))));
		const root = ops.rootHex;
		const aclDigest = digest(aclDomain, { owner: state.playerId, authorityDigest });
		const cert = mintEpochSealCert({
			objectId,
			epoch,
			cutDigest: computeTransferCutDigest(objectId, epoch, root, aclDigest, ops.tree.size),
			aclDigest,
			archiveIndexRoot: archived?.root ?? bytesToHex((await buildMerkleTree(entries)).root),
			archiveIndexSize: entries.length,
			authorityEpoch,
			authority: current,
			signers: keys,
		});
		const proofs = pending.map((_, i) => ops.getInclusionProof(i));
		if (target && archived) {
			state.cuts[state.cuts.indexOf(target)] = {
				seal: target.seal,
				root: target.root,
				archive: { ...archived.evidence, archiveRootSealCert: cert },
			};
			state.archiveEntries = entries;
			state.history = archived.historySnapshot;
			state.previousAnchor = archived.anchor;
		}
		pending.forEach((escrow, i) => {
			escrow.proof = proofs[i];
			escrow.record = { ...escrow.record, sealedAtEpoch: epoch };
		});
		state.cuts.push({ seal: cert, root, log: ops.tree.inputs });
		state.epoch++;
		return deepCloneCanonical(cert);
	} finally {
		sealing.delete(object);
	}
}

function mintInventoryCert(state: InventoryState, escrow: Escrow, cut: Cut): InventoryTransferCert {
	requireValid(escrow.proof, "missing inclusion proof");
	const live = mintLiveTransferCert({
		...transferOp(escrow),
		sealCert: cut.seal,
		authorityChain: state.chain,
		opMerkleRoot: cut.root,
		opInclusionProof: escrow.proof,
	});
	const cert = cut.archive ? upgradeTransferCertToArchived(live, cut.archive) : live;
	return deepCloneCanonical({ ...cert, asset: escrow.asset, intentDigest: escrow.intentDigest });
}

type InventoryCheckpoint = Omit<InventoryState, "observedPeerHandoffs" | "peerChains"> & {
	observedPeerHandoffs: [string, readonly ObservedAuthorityHandoff[]][];
	peerChains: [string, AuthorityChain][];
};

function checkpointState(state: InventoryState): InventoryCheckpoint {
	return { ...state, observedPeerHandoffs: [...state.observedPeerHandoffs], peerChains: [...state.peerChains] };
}

function unpackState(snapshot: InventoryCheckpoint): InventoryState {
	requireValid(
		Array.isArray(snapshot.observedPeerHandoffs) && Array.isArray(snapshot.peerChains),
		"missing peer handoffs"
	);
	const observedPeerHandoffs = new Map(snapshot.observedPeerHandoffs);
	const peerChains = new Map(snapshot.peerChains);
	requireValid(
		observedPeerHandoffs.size === snapshot.observedPeerHandoffs.length &&
			peerChains.size === snapshot.peerChains.length &&
			peerChains.size === observedPeerHandoffs.size,
		"invalid peer handoffs"
	);
	return { ...snapshot, observedPeerHandoffs, peerChains };
}

function validateCheckpoint(state: InventoryState, pin: ObjectTrustPin): void {
	const { playerId, chain, epoch } = state;
	requireValid(
		[
			state.active,
			state.issued,
			state.assetDigests,
			state.escrows,
			state.pruned,
			state.spentNonces,
			state.trades,
			state.redeemedNonces,
			state.abortedNonces,
			state.cuts,
			state.archiveEntries,
		].every(Array.isArray),
		"missing inventory records"
	);
	requireValid(
		playerId === inventoryOwner(pin) &&
			verifyAuthorityChain(chain, pin, epoch).ok &&
			chain.handoffs.every((link) => link.effectiveEpoch <= epoch),
		"invalid inventory checkpoint"
	);
	for (const [id, observed] of state.observedPeerHandoffs) {
		const peer = state.peerChains.get(id);
		requireValid(
			peer &&
				peer.pin.objectId === id &&
				id !== pin.objectId &&
				peer.handoffs.length > 0 &&
				verifyAuthorityChain(peer, peer.pin, Number.MAX_SAFE_INTEGER).ok &&
				compareBytes(encodeCanonical(observed), encodeCanonical(extractObservedAuthorityHandoffs(peer))) === 0,
			"invalid peer handoffs"
		);
		inventoryOwner(peer.pin);
	}
	const balances = new Map<string, number>();
	function adjust(id: string, delta: number): void {
		requireValid(isValidIdentifier(id), "invalid asset id");
		balances.set(id, (balances.get(id) ?? 0) + delta);
	}
	requireValid(new Set(state.issued).size === state.issued.length, "duplicate issuance");
	for (const id of state.issued) adjust(id, 1);
	const decisions = new Set<string>();
	function validateDecision(d: Decision, kind: Decision["kind"]): void {
		const key = JSON.stringify([d.srcObjectId, d.nonce]);
		requireValid(!decisions.has(key) && d.kind === kind && d.dstEpoch <= epoch, "conflicting destination decision");
		verifyDecision(d, pin, extractObservedAuthorityHandoffs(chain));
		decisions.add(key);
	}
	for (const receipt of state.redeemedNonces) {
		validateDecision(receipt, redeemed);
		adjust(receipt.assetId, 1);
	}
	for (const tombstone of state.abortedNonces) validateDecision(tombstone, aborted);
	const commitments = new Map(state.assetDigests);
	requireValid(
		commitments.size === state.assetDigests.length &&
			commitments.size === balances.size &&
			state.assetDigests.every(([id, hash]) => balances.has(id) && isDigestHex(hash)),
		"invalid asset commitments"
	);
	const held = new Set<string>();
	function claim(asset: InventoryAsset): void {
		validateAsset(asset, playerId);
		requireValid(commitments.get(asset.assetId) === digest(assetDomain, asset), "altered inventory asset");
		requireValid(!held.has(asset.assetId), "duplicate inventory asset");
		held.add(asset.assetId);
		adjust(asset.assetId, -1);
	}
	for (const asset of state.active) claim(asset);
	const spent = new Set(state.spentNonces);
	requireValid(
		spent.size === state.spentNonces.length && state.spentNonces.every(isValidIdentifier),
		"invalid spent nonces"
	);
	for (const { nonce, finalizedAssetId } of state.pruned) {
		requireValid(spent.delete(nonce), "invalid pruned nonce");
		if (finalizedAssetId !== null) adjust(finalizedAssetId, -1);
	}
	const trades = new Map(state.trades.map((t) => [t.tradeId, t.intentDigest]));
	requireValid(
		trades.size === state.trades.length &&
			state.trades.every((t) => isValidIdentifier(t.tradeId) && isDigestHex(t.intentDigest)),
		"invalid trades"
	);
	const sealed = new Map<number, Escrow[]>();
	for (const escrow of state.escrows) {
		const { record, destination, asset, tradeId, intentDigest, settlement } = escrow;
		const { reservation: r, reserveEpoch, expiryEpoch, reservationDigest, phase } = record;
		validateReservation(r);
		requireValid(
			spent.delete(r.nonce) &&
				r.srcObjectId === pin.objectId &&
				r.dstObjectId === destination.objectId &&
				r.recipient === inventoryOwner(destination) &&
				Number.isSafeInteger(reserveEpoch) &&
				reserveEpoch >= 0 &&
				reserveEpoch <= epoch &&
				Number.isSafeInteger(expiryEpoch) &&
				expiryEpoch === reserveEpoch + r.ttlEpochs &&
				reservationDigest === computeReservationDigest(r) &&
				(tradeId === null ? intentDigest === null : isDigestHex(intentDigest) && trades.get(tradeId) === intentDigest),
			"invalid escrow record"
		);
		validateCommitments({ ...transferOp(escrow), reservationDigest }, playerId, asset, intentDigest);
		if (phase === "reserved") {
			requireValid(settlement === undefined, "unexpected settlement");
			claim(asset);
		} else {
			requireValid(
				settlement &&
					(phase === "finalized" || phase === "aborted") &&
					settlement.kind === (phase === "finalized" ? redeemed : aborted) &&
					settlement.srcObjectId === pin.objectId &&
					settlement.assetId === asset.assetId &&
					settlement.nonce === r.nonce &&
					settlement.reservationDigest === reservationDigest,
				"invalid settlement"
			);
			const observed = state.observedPeerHandoffs.get(destination.objectId) ?? [];
			requireValid(observed.length >= settlement.dstAuthorityChain.handoffs.length, "missing peer handoffs");
			verifyDecision(settlement, destination, observed);
			if (phase === "finalized") adjust(asset.assetId, -1);
		}
		if (reserveEpoch === epoch)
			requireValid(escrow.proof === undefined && record.sealedAtEpoch === undefined, "premature proof");
		else {
			requireValid(escrow.proof && record.sealedAtEpoch === reserveEpoch, "missing sealed reserve");
			const group = sealed.get(reserveEpoch) ?? [];
			group.push(escrow);
			sealed.set(reserveEpoch, group);
		}
	}
	requireValid(spent.size === 0 && [...balances.values()].every((n) => n === 0), "missing inventory record");
	validateCuts(state, sealed);
}

function validateCuts(state: InventoryState, sealed: Map<number, Escrow[]>): void {
	const { chain, archiveEntries } = state;
	const history = CompactMerkleAccumulator.fromSnapshot(state.history);
	const index = new CompactMerkleAccumulator();
	const roots = [bytesToHex(index.root())];
	let ordinal = 0;
	for (const entry of archiveEntries) {
		const record = decodeCanonical(entry) as Record<string, unknown>;
		requireValid(
			record.objectId === chain.pin.objectId &&
				record.startOrdinal === ordinal &&
				typeof record.endOrdinal === "number" &&
				Number.isSafeInteger(record.endOrdinal) &&
				record.endOrdinal >= ordinal,
			"invalid archive entry"
		);
		ordinal = record.endOrdinal + 1;
		roots.push(bytesToHex(index.append(entry).root()));
	}
	requireValid(history.size === ordinal && isDigestHex(state.previousAnchor), "invalid archive history");
	const epochs = new Set<number>();
	for (const cut of state.cuts) {
		const { seal, root, archive } = cut;
		const group = sealed.get(seal.epoch) ?? [];
		requireValid(
			!epochs.has(seal.epoch) &&
				seal.epoch < state.epoch &&
				verifyEpochSealCert(seal, chain, chain.pin).ok &&
				roots[seal.archiveIndexSize] === seal.archiveIndexRoot &&
				seal.cutDigest === computeTransferCutDigest(seal.objectId, seal.epoch, root, seal.aclDigest, group.length),
			"invalid checkpoint seal"
		);
		epochs.add(seal.epoch);
		sealed.delete(seal.epoch);
		if (archive) {
			const later = archive.archiveRootSealCert;
			requireValid(
				later.epoch > seal.epoch &&
					later.epoch < state.epoch &&
					roots[later.archiveIndexSize] === later.archiveIndexRoot &&
					verifyEpochSealCert(later, chain, chain.pin).ok &&
					!archive.authorityChain,
				"invalid archived seal"
			);
		} else {
			const log = new CompactMerkleAccumulator();
			requireValid(cut.log.length === group.length, "missing operation");
			for (const leaf of cut.log) log.append(leaf);
			requireValid(bytesToHex(log.root()) === root, "invalid operation log");
		}
		group.forEach((escrow, i) => {
			requireValid(escrow.proof?.leafIndex === i, "invalid reserve index");
			mintInventoryCert(state, escrow, cut);
		});
	}
	requireValid(!sealed.size, "missing inventory cut");
}

export class PlayerInventoryObject {
	/** The single-owner default trusts the owner never to fork the inventory.
	 * An independent realm or BFT genesis authority prevents unilateral owner
	 * equivocation. Its first signer binds the object ID and its quorum governs seals. */
	constructor(
		playerId: string,
		publicKey: Uint8Array,
		assets: readonly InventoryAsset[] = [],
		epoch = 0,
		genesisAuthority: AuthoritySet = { profile: "creator-certified", quorum: 1, signers: [{ id: playerId, publicKey }] }
	) {
		const pin = createObjectTrustPin({
			objectId: deriveCreatorBoundObjectId(namespace, genesisAuthority.signers[0].publicKey, playerId),
			creatorBoundNamespace: namespace,
			creatorBoundSalt: playerId,
			genesisAuthority,
		});
		requireValid(Number.isSafeInteger(epoch) && epoch >= 0, "invalid inventory epoch");
		const active = deepCloneCanonical([...assets]);
		for (const asset of active) validateAsset(asset, playerId);
		const issued = active.map((a) => a.assetId);
		requireValid(new Set(issued).size === issued.length, "duplicate initial asset");
		inventories.set(this, {
			playerId,
			chain: { pin, handoffs: [] },
			epoch,
			issued,
			assetDigests: active.map((asset) => [asset.assetId, digest(assetDomain, asset)]),
			active,
			escrows: [],
			spentNonces: [],
			trades: [],
			redeemedNonces: [],
			abortedNonces: [],
			cuts: [],
			archiveEntries: [],
			history: new CompactMerkleAccumulator().snapshot(),
			previousAnchor: digest("ts-drp/inventory-genesis/v1", pin),
			pruned: [],
			observedPeerHandoffs: new Map(),
			peerChains: new Map(),
		});
	}

	get inventoryObjectId(): string {
		return read(this).chain.pin.objectId;
	}
	get playerId(): string {
		return read(this).playerId;
	}
	get epoch(): number {
		return read(this).epoch;
	}
	get pin(): ObjectTrustPin {
		return deepCloneCanonical(read(this).chain.pin);
	}
	get authorityChain(): AuthorityChain {
		return deepCloneCanonical(read(this).chain);
	}
	get activeAssets(): readonly InventoryAsset[] {
		return deepCloneCanonical(read(this).active);
	}
	get reservations(): readonly SagaReservationRecord[] {
		return deepCloneCanonical(read(this).escrows.map((e) => e.record));
	}

	reserve(assetId: string, destination: ObjectTrustPin, nonce: string, ttlEpochs: number): SagaReservationRecord {
		return reserve(writable(this), assetId, deepCloneCanonical(destination), nonce, ttlEpochs);
	}

	sealEpoch(signers: Keys): Promise<EpochSealCert> {
		return seal(this, signers);
	}

	rotateAuthority(nextAuthority: AuthoritySet, signers: Keys): void {
		const state = writable(this);
		const previous = authority(state);
		requireValid(
			![...state.redeemedNonces, ...state.abortedNonces].some((d) => d.dstEpoch === state.epoch),
			"seal existing decisions before rotation"
		);
		const handoff = mintAuthorityHandoffLink({
			objectId: this.inventoryObjectId,
			fromAuthorityEpoch: previous.authorityEpoch,
			effectiveEpoch: state.epoch,
			previousAuthority: previous.authority,
			nextAuthority,
			signers,
		});
		state.chain = { pin: state.chain.pin, handoffs: [...state.chain.handoffs, handoff] };
	}

	/** Certify the archive index in a subsequent epoch. Escrow witnesses remain snapshot-critical. */
	archiveEpoch(epoch: number, signers: Keys): Promise<EpochSealCert> {
		return seal(this, signers, epoch);
	}

	pruneEpoch(epoch: number): void {
		const state = writable(this);
		requireValid(
			!state.escrows.some((e) => e.record.reserveEpoch === epoch && e.record.phase === "reserved"),
			"unreconciled-reserve-in-epoch"
		);
		requireValid(
			state.cuts.some((c) => c.seal.epoch === epoch),
			"epoch not sealed"
		);
		for (const { record } of state.escrows)
			if (record.reserveEpoch === epoch) {
				state.pruned.push({
					nonce: record.reservation.nonce,
					finalizedAssetId: record.phase === "finalized" ? record.reservation.assetId : null,
				});
			}
		state.cuts = state.cuts.filter((c) => c.seal.epoch !== epoch);
		state.escrows = state.escrows.filter((e) => e.record.reserveEpoch !== epoch);
	}

	mintTransferCert(nonce: string): InventoryTransferCert {
		const state = read(this);
		const escrow = escrowFor(state, nonce);
		const cut = state.cuts.find((c) => c.seal.epoch === escrow.record.reserveEpoch);
		requireValid(cut && escrow.record.phase === "reserved", "no sealed reservation");
		return mintInventoryCert(state, escrow, cut);
	}

	redeem(cert: TransferCert, expectedSourcePin: ObjectTrustPin, signers: Keys): DestinationRedemptionReceipt {
		return redeem(writable(this), cert, expectedSourcePin, signers);
	}

	attestNonRedemption(record: SagaReservationRecord, signers: Keys): DestinationNonRedemptionAttestation {
		return attest(writable(this), deepCloneCanonical(record), signers);
	}

	finalize(receipt: DestinationRedemptionReceipt): void {
		reconcile(writable(this), deepCloneCanonical(receipt), redeemed);
	}

	abort(attestation: DestinationNonRedemptionAttestation): void {
		reconcile(writable(this), deepCloneCanonical(attestation), aborted);
	}

	/** For bilateral trades, persist checkpointPair instead. Checksums detect corruption, not rollback. */
	serialize(): Uint8Array {
		const state = checkpointState(read(this));
		return encodeCanonical({ state, checksum: digest(checkpointDomain, state) });
	}

	static restore(bytes: Uint8Array, expectedPin: ObjectTrustPin): PlayerInventoryObject {
		const { state: snapshot, checksum } = decodeCanonical(bytes) as {
			state: InventoryCheckpoint;
			checksum: string;
		};
		requireValid(checksum === digest(checkpointDomain, snapshot), "invalid inventory checkpoint");
		const state = unpackState(snapshot);
		validateCheckpoint(state, expectedPin);
		const object = new PlayerInventoryObject(
			state.playerId,
			expectedPin.genesisAuthority.signers[0].publicKey,
			[],
			state.epoch,
			expectedPin.genesisAuthority
		);
		inventories.set(object, state);
		return object;
	}
}

/** The genesis supply survives pruning. A matching destination receipt consumes the source
 * claim immediately, even if its non-spendable reconciliation record is still retained. */
export function assertGlobalAssetConservation(objects: readonly PlayerInventoryObject[]): ReadonlyMap<string, number> {
	const states = objects.map(read);
	const counts = new Map<string, number>();
	const byId = new Map(states.map((s) => [s.chain.pin.objectId, s]));
	requireValid(byId.size === objects.length, "duplicate inventory");
	for (const state of states) {
		for (const id of state.issued) {
			requireValid(!counts.has(id), "duplicate issuance");
			counts.set(id, 0);
		}
	}
	function count(id: string): void {
		const n = counts.get(id);
		requireValid(n !== undefined, "unknown asset " + id);
		counts.set(id, n + 1);
	}
	for (const state of states) {
		for (const asset of state.active) count(asset.assetId);
		for (const { record, asset } of state.escrows) {
			if (record.phase !== "reserved") continue;
			const destination = byId.get(record.reservation.dstObjectId);
			const decision = destination && decisionFor(destination, record.reservation);
			if (decision?.kind === redeemed && decision.reservationDigest === record.reservationDigest) continue;
			count(asset.assetId);
		}
	}
	for (const [id, n] of counts) requireValid(n === 1, `asset ${id} has ${n} claims`);
	return counts;
}

/** Local atomic coordinator. Each synchronous transition publishes both staged inventory states
 * together. Seals can arrive independently and a missing quorum leaves both offers locked. */
export class BilateralInventoryTradeCoordinator {
	/** Persist this single blob in one atomic storage write after each trade transition.
	 * Never combine independently saved inventories for bilateral recovery. */
	static checkpointPair(a: PlayerInventoryObject, b: PlayerInventoryObject): Uint8Array {
		requireValid(a.inventoryObjectId !== b.inventoryObjectId, "duplicate inventory");
		const pair = [a.serialize(), b.serialize()];
		return encodeCanonical({ pair, checksum: digest("ts-drp/inventory-pair/v1", pair) });
	}

	/** Restore both or neither. Supply independent pins when loading from untrusted storage. */
	static restorePair(bytes: Uint8Array, pins?: Pair<ObjectTrustPin>): Pair<PlayerInventoryObject> {
		const { pair, checksum } = decodeCanonical(bytes) as { pair: Pair<Uint8Array>; checksum: string };
		requireValid(
			Array.isArray(pair) && pair.length === 2 && checksum === digest("ts-drp/inventory-pair/v1", pair),
			"invalid pair checkpoint"
		);
		function restore(i: number): PlayerInventoryObject {
			const pin = pins?.[i] ?? (decodeCanonical(pair[i]) as { state: { chain: AuthorityChain } }).state.chain.pin;
			return PlayerInventoryObject.restore(pair[i], pin);
		}
		const a = restore(0);
		const b = restore(1);
		requireValid(a.inventoryObjectId !== b.inventoryObjectId, "duplicate inventory");
		return [a, b];
	}

	readonly #players: Pair<PlayerInventoryObject>;
	readonly #terms: InventoryTradeTerms;

	constructor(first: PlayerInventoryObject, second: PlayerInventoryObject, terms: InventoryTradeTerms) {
		requireValid(
			first.inventoryObjectId !== second.inventoryObjectId &&
				first.playerId !== second.playerId &&
				terms.offers.length === 2 &&
				terms.offers[0].assetId !== terms.offers[1].assetId,
			"invalid trade participants or offers"
		);
		this.#players = [first, second];
		this.#terms = deepCloneCanonical(terms);
	}

	prepare(): ReturnType<typeof prepareOutcomeIntent> {
		const { offers, tradeId, ttlEpochs } = this.#terms;
		// OutcomeCommit has one approval per party. The current lead signer consents;
		// sealing each reserve still requires that inventory's full quorum.
		const counterparties = this.#players.map((player) =>
			bytesToHex(authority(read(player)).authority.signers[0].publicKey)
		);
		const legs = this.#players.map((player, i) => {
			const asset = player.activeAssets.find((item) => item.assetId === offers[i].assetId);
			requireValid(asset, "offered asset unavailable");
			return {
				asset,
				nonce: offers[i].nonce,
				srcObjectId: player.inventoryObjectId,
				dstObjectId: this.#players[1 - i].inventoryObjectId,
			};
		});
		// The agreement has its own immutable context, independent of either inventory clock.
		const anchorDigest = digest("ts-drp/inventory-trade/v1", { tradeId, objects: legs.map((l) => l.srcObjectId) });
		return prepareOutcomeIntent({
			aclDigest: digest(aclDomain, counterparties),
			anchorDigest,
			objectId: "trade:" + anchorDigest,
			epoch: 0,
			clientOperationId: tradeId,
			counterparties,
			outcomeKind: "inventory-swap",
			exactCanonicalPayloadBytes: encodeCanonical({ tradeId, legs, ttlEpochs }),
		});
	}

	coSign(firstKey: Uint8Array, secondKey: Uint8Array): OutcomeCommitOperation {
		const prepared = this.prepare();
		const approvals = [firstKey, secondKey].map((key) => ({
			signer: bytesToHex(ed25519.getPublicKey(key)),
			signature: ed25519.sign(prepared.registeredDigest, key),
		}));
		return createOutcomeCommitOperation({ prepared, approvals });
	}

	#atomic<T>(transition: (states: Pair<InventoryState>) => T): T {
		const [a, b] = this.#players;
		const stage = (player: PlayerInventoryObject): InventoryState =>
			unpackState(deepCloneCanonical(checkpointState(writable(player))));
		const states: Pair<InventoryState> = [stage(a), stage(b)];
		const result = transition(states);
		inventories.set(a, states[0]);
		inventories.set(b, states[1]);
		return result;
	}

	reserve(operation: OutcomeCommitOperation): Pair<SagaReservationRecord> {
		const { intent, intentDigest } = this.prepare();
		const result = verifyOutcomeCommitOperation({
			operation,
			expectedAclDigest: intent.aclDigest,
			expectedAnchorDigest: intent.anchorDigest,
			expectedEpoch: intent.epoch,
			expectedObjectId: intent.objectId,
		});
		requireValid(result.ok && result.verified.intentDigest === intentDigest, "invalid co-signed trade agreement");
		const { tradeId, offers, ttlEpochs } = this.#terms;
		return this.#atomic((states) => {
			function leg(i: number): SagaReservationRecord {
				const state = states[i];
				requireValid(!state.trades.some((t) => t.tradeId === tradeId), "trade already used");
				state.trades.push({ tradeId, intentDigest });
				return reserve(
					state,
					offers[i].assetId,
					states[1 - i].chain.pin,
					offers[i].nonce,
					ttlEpochs,
					tradeId,
					intentDigest
				);
			}
			return [leg(0), leg(1)];
		});
	}

	#legs(states: Pair<InventoryState>): Pair<Escrow> {
		const { tradeId, offers, ttlEpochs } = this.#terms;
		function leg(i: number): Escrow {
			const escrow = escrowFor(states[i], offers[i].nonce);
			const r = escrow.record.reservation;
			requireValid(
				escrow.tradeId === tradeId &&
					escrow.intentDigest !== null &&
					r.assetId === offers[i].assetId &&
					r.ttlEpochs === ttlEpochs &&
					r.dstObjectId === states[1 - i].chain.pin.objectId,
				"wrong trade"
			);
			return escrow;
		}
		const a = leg(0);
		const b = leg(1);
		requireValid(a.intentDigest === b.intentDigest, "mismatched trade commitments");
		return [a, b];
	}

	async seal(keys: Pair<Keys>): Promise<void> {
		const legs = this.#legs([read(this.#players[0]), read(this.#players[1])]);
		for (const [i, leg] of legs.entries()) {
			if (!leg.proof) await this.#players[i].sealEpoch(keys[i]);
		}
	}

	certificates(): Pair<InventoryTransferCert> {
		const [a, b] = this.#players;
		this.#legs([read(a), read(b)]);
		return [a.mintTransferCert(this.#terms.offers[0].nonce), b.mintTransferCert(this.#terms.offers[1].nonce)];
	}

	/** Certificates and receipts are ordered by source. Signing keys are ordered by inventory. */
	redeem(certs: Pair<TransferCert>, keys: Pair<Keys>): Pair<DestinationRedemptionReceipt> {
		const copies = deepCloneCanonical(certs);
		const { tradeId, offers, ttlEpochs } = this.#terms;
		return this.#atomic((states) => {
			const trade = states[0].trades.find((t) => t.tradeId === tradeId);
			requireValid(
				trade && trade.intentDigest === states[1].trades.find((t) => t.tradeId === tradeId)?.intentDigest,
				"mismatched trade commitments"
			);
			const commitment = trade.intentDigest;
			// Only decisions durable before this transition can override expiry. A
			// freshly staged first delivery must never bypass the second clock.
			const alreadyDelivered = copies.map((cert, i) => {
				const prior = decisionFor(states[1 - i], cert.reservation);
				return prior?.kind === redeemed && prior.reservationDigest === cert.reservationDigest;
			});
			function deliver(i: number): DestinationRedemptionReceipt {
				const source = states[i];
				const destination = states[1 - i];
				const r = copies[i].reservation;
				requireValid(
					r.assetId === offers[i].assetId && r.nonce === offers[i].nonce && r.ttlEpochs === ttlEpochs,
					"invalid trade leg"
				);
				// After pruning, the durable decision and agreement still authenticate retries.
				if (!decisionFor(destination, r)) {
					const { record, intentDigest } = escrowFor(source, r.nonce);
					requireValid(
						record.phase === "reserved" && record.opRef === copies[i].opRef && intentDigest === commitment,
						"invalid trade leg"
					);
					requireValid(alreadyDelivered[1 - i] || source.epoch < record.expiryEpoch, "trade expired");
				}
				return redeem(destination, copies[i], source.chain.pin, keys[1 - i], commitment);
			}
			return [deliver(0), deliver(1)];
		});
	}

	finalize(receipts: Pair<DestinationRedemptionReceipt>): void {
		const copies = deepCloneCanonical(receipts);
		this.#atomic((states) => {
			this.#legs(states).forEach((leg, i) => reconcile(states[i], copies[i], redeemed, leg.intentDigest));
		});
	}

	abort(keys: Pair<Keys>): Pair<DestinationNonRedemptionAttestation> {
		return this.#atomic((states) => {
			const legs = this.#legs(states);
			function cancel(i: number): DestinationNonRedemptionAttestation {
				const no = attest(states[1 - i], legs[i].record, keys[1 - i]);
				reconcile(states[i], no, aborted, legs[i].intentDigest);
				return no;
			}
			return [cancel(0), cancel(1)];
		});
	}
}
