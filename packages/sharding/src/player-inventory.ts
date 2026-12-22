import { ed25519 } from "@noble/curves/ed25519.js";
import { compareBytes, decodeCanonical, deepCloneCanonical, encodeCanonical } from "@ts-drp/canonical";
import {
	buildMerkleTree,
	inclusionProof,
	type InclusionProof,
	verifyArchiveIndexEntry,
	verifyInclusion,
} from "@ts-drp/compaction";
import {
	createOutcomeCommitOperation,
	type OutcomeCommitOperation,
	prepareOutcomeIntent,
	verifyOutcomeCommitOperation,
} from "@ts-drp/outcome-commit";

import {
	createObjectTrustPin,
	deriveCreatorBoundObjectId,
	mintAuthorityHandoffLink,
	mintEpochSealCert,
	type SignerKeyMaterial,
	verifyAuthorityChain,
	verifyEpochSealCert,
} from "./authority-chain.js";
import {
	bytesToHex,
	canonicalDomainHashHex as digest,
	hexToBytes,
	isDigestHex,
	isValidIdentifier,
	isValidObjectId,
	signDomainPayload,
	verifyQuorumSignatures,
} from "./crypto.js";
import {
	type AuthorityChain,
	type AuthoritySet,
	type DestinationNonRedemptionAttestation,
	type DestinationRedemptionReceipt,
	SHARDING_DOMAINS as domains,
	type EpochSealCert,
	type ObjectTrustPin,
	type SagaReservationRecord,
	type TransferCert,
	type TransferCertVerifyResult,
	type TransferCutProof,
	type TransferReservation,
	type VerifiedAuthorityState,
} from "./types.js";

const namespace = "player-inventory";
const assetDomain = "ts-drp/inventory-asset/v1";
const cutDomain = "ts-drp/inventory-cut/v1";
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
}

type Cut = {
	seal: EpochSealCert;
	root: string;
} & (
	| { log: readonly Uint8Array[]; archive?: never }
	| { archive: { entry: Uint8Array; proof: InclusionProof; seal: EpochSealCert } }
);

interface InventoryState {
	playerId: string;
	chain: AuthorityChain;
	epoch: number;
	issued: string[];
	active: InventoryAsset[];
	escrows: Escrow[];
	spentNonces: string[];
	trades: { tradeId: string; intentDigest: string }[];
	redeemedNonces: DestinationRedemptionReceipt[];
	abortedNonces: DestinationNonRedemptionAttestation[];
	cuts: Cut[];
	archiveEntries: Uint8Array[];
}

function requireValid(condition: unknown, reason: string): asserts condition {
	if (!condition) throw new Error(reason);
}

function inventoryOwner(pin: ObjectTrustPin): string {
	const owner = pin.creatorBoundSalt;
	requireValid(
		pin.creatorBoundNamespace === namespace &&
			isValidIdentifier(owner) &&
			pin.genesisEpoch === 0 &&
			pin.genesisAuthority.profile === "creator-certified" &&
			pin.genesisAuthority.signers[0]?.id === owner,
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
	requireValid(
		isValidIdentifier(r.nonce) &&
			isValidIdentifier(r.assetId) &&
			isValidIdentifier(r.owner) &&
			isValidIdentifier(r.recipient) &&
			r.srcObjectId !== r.dstObjectId &&
			isValidObjectId(r.srcObjectId) &&
			isValidObjectId(r.dstObjectId) &&
			Number.isSafeInteger(r.ttlEpochs) &&
			r.ttlEpochs > 0 &&
			isDigestHex(r.metadataDigest),
		"invalid reservation"
	);
}

function authority(state: InventoryState): VerifiedAuthorityState {
	const result = verifyAuthorityChain(state.chain, state.chain.pin, state.epoch);
	if (!result.ok) throw new Error(result.reason);
	return result.state;
}

function operationRef(epoch: number, reservationDigest: string, intentDigest: string | null): string {
	return digest(domains.transferOpLeaf, { epoch, reservationDigest, intentDigest });
}

function leaf({ record, asset, intentDigest }: Escrow): Uint8Array {
	return encodeCanonical({ opRef: record.opRef, reservationDigest: record.reservationDigest, asset, intentDigest });
}

function cutDigest(objectId: string, epoch: number, root: string, size: number): string {
	return digest(cutDomain, { objectId, epoch, opMerkleRoot: root, opCount: size });
}

// One index record per compacted cut. The signed cut binds its epoch, operation count and payload root.
function archiveEntry(seal: EpochSealCert, root: string, ordinal: number): Uint8Array {
	return encodeCanonical({
		objectId: seal.objectId,
		startOrdinal: ordinal,
		endOrdinal: ordinal,
		recordCount: 1,
		segmentDigest: seal.cutDigest,
		payloadDigest: root,
	});
}

function openTransfer(
	cert: TransferCert,
	pin: ObjectTrustPin
): { asset: InventoryAsset; intentDigest: string | null; verifiedAuthority: VerifiedAuthorityState } {
	const { reservation: r, sealCert: seal, cutProof: proof, authorityChain: chain, epoch, srcObjectId } = cert;
	const owner = inventoryOwner(pin);
	validateReservation(r);
	requireValid(
		cert.kind === "ts-drp-transfer-cert" &&
			cert.version === 1 &&
			srcObjectId === pin.objectId &&
			r.srcObjectId === srcObjectId &&
			r.owner === owner &&
			epoch === seal.epoch &&
			cert.reservationDigest === digest(domains.transferReservation, r),
		"invalid transfer binding"
	);
	const result = verifyEpochSealCert(seal, chain, pin);
	if (!result.ok) throw new Error(result.reason);
	const { asset, intentDigest } = decodeCanonical(cert.exactCanonicalOpLeafBytes) as {
		asset: InventoryAsset;
		intentDigest: string | null;
	};
	validateAsset(asset, owner);
	requireValid(
		asset.assetId === r.assetId &&
			digest(assetDomain, asset) === r.metadataDigest &&
			(intentDigest === null || isDigestHex(intentDigest)) &&
			cert.opRef === operationRef(epoch, cert.reservationDigest, intentDigest) &&
			compareBytes(
				cert.exactCanonicalOpLeafBytes,
				encodeCanonical({ asset, intentDigest, opRef: cert.opRef, reservationDigest: cert.reservationDigest })
			) === 0,
		"invalid transfer leaf"
	);
	requireValid(proof.mode === "live" || proof.mode === "archived", "invalid proof mode");
	const root = proof.mode === "live" ? proof.opMerkleRoot : proof.archivedOpMerkleRoot;
	const path = proof.opInclusionProof;
	const rootBytes = hexToBytes(root);
	requireValid(
		rootBytes?.length === 32 &&
			seal.cutDigest === cutDigest(srcObjectId, epoch, root, path.treeSize) &&
			verifyInclusion(cert.exactCanonicalOpLeafBytes, path, rootBytes),
		"invalid operation inclusion"
	);
	if (proof.mode === "archived") {
		const {
			archiveRootSealCert: later,
			archiveIndexInclusionProof: index,
			exactCanonicalArchiveIndexEntryBytes: entry,
		} = proof;
		requireValid(
			proof.archivedEpoch === epoch &&
				proof.archivedCutDigest === seal.cutDigest &&
				later.epoch > epoch &&
				verifyEpochSealCert(later, chain, pin).ok &&
				later.archiveIndexSize === index.treeSize &&
				compareBytes(entry, archiveEntry(seal, root, index.leafIndex)) === 0 &&
				verifyArchiveIndexEntry(entry, index, later.archiveIndexRoot),
			"invalid archive inclusion"
		);
	}
	return { asset, intentDigest, verifiedAuthority: result.authority };
}

export function verifyInventoryTransferCert(cert: TransferCert, expectedPin: ObjectTrustPin): TransferCertVerifyResult {
	try {
		const copy = deepCloneCanonical(cert);
		const { verifiedAuthority } = openTransfer(copy, expectedPin);
		return { ok: true, cert: copy, mode: copy.cutProof.mode, verifiedAuthority };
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
	const reservationDigest = digest(domains.transferReservation, reservation);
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

function verifyDecision(decision: Decision, pin: ObjectTrustPin): void {
	const { signatures, dstAuthorityChain, ...payload } = decision;
	const verified = verifyAuthorityChain(dstAuthorityChain, pin, payload.dstEpoch);
	requireValid(
		verified.ok &&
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
	const reservationDigest = digest(domains.transferReservation, r);
	const previous = decisionFor(state, r);
	if (previous) {
		requireValid(previous.reservationDigest === reservationDigest, "conflicting nonce");
		requireValid(asset ? previous.kind === redeemed : previous.kind === aborted, "redemption conflicts with tombstone");
		return previous;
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
	if (decision.kind === redeemed && asset) {
		requireValid(!state.active.some((item) => item.assetId === assetId), "asset already present");
		state.active.push({ ...asset, ownerId: state.playerId });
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
	const { asset, intentDigest } = openTransfer(cert, pin);
	requireValid(intentDigest === expectedIntent, "bilateral agreement required");
	const receipt = decide(state, cert.reservation, keys, asset);
	requireValid(receipt.kind === redeemed, "expected redemption");
	return deepCloneCanonical(receipt);
}

function attest(state: InventoryState, record: SagaReservationRecord, keys: Keys): DestinationNonRedemptionAttestation {
	requireValid(
		record.reservationDigest === digest(domains.transferReservation, record.reservation),
		"altered reservation"
	);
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
	verifyDecision(decision, destination);
	const phase = decision.kind === redeemed ? "finalized" : "aborted";
	if (record.phase === phase) return;
	requireValid(record.phase === "reserved", "already reconciled");
	if (phase === "aborted") state.active.push(asset);
	escrow.record = { ...record, phase };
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

async function seal(object: PlayerInventoryObject, keys: Keys, archiveEpoch?: number): Promise<EpochSealCert> {
	const state = writable(object);
	const { epoch } = state;
	requireValid(Number.isSafeInteger(epoch + 1), "epoch exhausted");
	const target = state.cuts.find((c) => c.seal.epoch === archiveEpoch);
	if (archiveEpoch !== undefined) requireValid(target && !target.archive, "epoch is missing or archived");
	const entries = [...state.archiveEntries];
	if (target) entries.push(archiveEntry(target.seal, target.root, entries.length));
	const pending = state.escrows.filter((e) => e.record.reserveEpoch === epoch);
	sealing.add(object);
	try {
		const [ops, index] = await Promise.all([buildMerkleTree(pending.map(leaf)), buildMerkleTree(entries)]);
		const root = bytesToHex(ops.root);
		const { objectId, authorityEpoch, authority: current, authorityDigest } = authority(state);
		const cert = mintEpochSealCert({
			objectId,
			epoch,
			cutDigest: cutDigest(objectId, epoch, root, ops.size),
			aclDigest: digest(aclDomain, { owner: state.playerId, authorityDigest }),
			archiveIndexRoot: bytesToHex(index.root),
			archiveIndexSize: index.size,
			authorityEpoch,
			authority: current,
			signers: keys,
		});
		const proofs = pending.map((_, i) => inclusionProof(ops, i));
		if (target) {
			const last = index.size - 1;
			// Drop the live operation log. Pending reservations retain just the data
			// needed to reconstruct their own leaf and prove it against this cut.
			state.cuts[state.cuts.indexOf(target)] = {
				seal: target.seal,
				root: target.root,
				archive: { entry: entries[last], proof: inclusionProof(index, last), seal: cert },
			};
			state.archiveEntries = entries;
		}
		pending.forEach((escrow, i) => {
			escrow.proof = proofs[i];
			escrow.record = { ...escrow.record, sealedAtEpoch: epoch };
		});
		state.cuts.push({ seal: cert, root, log: ops.inputs });
		state.epoch++;
		return deepCloneCanonical(cert);
	} finally {
		sealing.delete(object);
	}
}

export class PlayerInventoryObject {
	constructor(playerId: string, publicKey: Uint8Array, assets: readonly InventoryAsset[] = [], epoch = 0) {
		const pin = createObjectTrustPin({
			objectId: deriveCreatorBoundObjectId(namespace, publicKey, playerId),
			creatorBoundNamespace: namespace,
			creatorBoundSalt: playerId,
			genesisAuthority: { profile: "creator-certified", quorum: 1, signers: [{ id: playerId, publicKey }] },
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
			active,
			escrows: [],
			spentNonces: [],
			trades: [],
			redeemedNonces: [],
			abortedNonces: [],
			cuts: [],
			archiveEntries: [],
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
		state.cuts = state.cuts.filter((c) => c.seal.epoch !== epoch);
		state.escrows = state.escrows.filter((e) => e.record.reserveEpoch !== epoch);
	}

	mintTransferCert(nonce: string): TransferCert {
		const state = read(this);
		const escrow = escrowFor(state, nonce);
		const { record, proof } = escrow;
		const { reservation, reservationDigest, opRef, reserveEpoch: epoch } = record;
		const cut = state.cuts.find((c) => c.seal.epoch === epoch);
		requireValid(cut && proof && record.phase === "reserved", "no sealed reservation");
		const cutProof: TransferCutProof = cut.archive
			? {
					mode: "archived",
					archivedEpoch: epoch,
					archivedCutDigest: cut.seal.cutDigest,
					archivedOpMerkleRoot: cut.root,
					opInclusionProof: proof,
					exactCanonicalArchiveIndexEntryBytes: cut.archive.entry,
					archiveIndexInclusionProof: cut.archive.proof,
					archiveRootSealCert: cut.archive.seal,
				}
			: { mode: "live", opMerkleRoot: cut.root, opInclusionProof: proof };
		return deepCloneCanonical({
			kind: "ts-drp-transfer-cert",
			version: 1,
			srcObjectId: this.inventoryObjectId,
			epoch,
			opRef,
			reservation,
			reservationDigest,
			exactCanonicalOpLeafBytes: cut.archive ? leaf(escrow) : cut.log[proof.leafIndex],
			sealCert: cut.seal,
			cutProof,
			authorityChain: state.chain,
		});
	}

	redeem(cert: TransferCert, expectedSourcePin: ObjectTrustPin, signers: Keys): DestinationRedemptionReceipt {
		return redeem(writable(this), deepCloneCanonical(cert), expectedSourcePin, signers);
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

	/** Local durable checkpoints exclude signing keys. The checksum detects corruption, not rollback. */
	serialize(): Uint8Array {
		const state = read(this);
		return encodeCanonical({ state, checksum: digest(checkpointDomain, state) });
	}

	static restore(bytes: Uint8Array, expectedPin: ObjectTrustPin): PlayerInventoryObject {
		const { state, checksum } = decodeCanonical(bytes) as { state: InventoryState; checksum: string };
		requireValid(
			checksum === digest(checkpointDomain, state) &&
				state.playerId === inventoryOwner(expectedPin) &&
				verifyAuthorityChain(state.chain, expectedPin, state.epoch).ok,
			"invalid inventory checkpoint"
		);
		const object = new PlayerInventoryObject(
			state.playerId,
			expectedPin.genesisAuthority.signers[0].publicKey,
			[],
			state.epoch
		);
		for (const asset of state.active) validateAsset(asset, state.playerId);
		for (const receipt of [...state.redeemedNonces, ...state.abortedNonces]) verifyDecision(receipt, expectedPin);
		for (const cut of state.cuts)
			requireValid(verifyEpochSealCert(cut.seal, state.chain, expectedPin).ok, "invalid checkpoint seal");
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
		const counterparties = this.#players.map((player) => bytesToHex(player.pin.genesisAuthority.signers[0].publicKey));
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
		const states: Pair<InventoryState> = [deepCloneCanonical(writable(a)), deepCloneCanonical(writable(b))];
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

	certificates(): Pair<TransferCert> {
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
					requireValid(source.epoch < record.expiryEpoch, "trade expired");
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
