import { decodeCanonical, encodeCanonical } from "@ts-drp/canonical";

import {
	mergeObservedAuthorityHandoffs,
	type SignerKeyMaterial,
	verifyAuthorityChain,
	verifyObservedAuthorityHandoffs,
} from "./authority-chain.js";
import {
	canonicalDomainHashHex,
	isDigestHex,
	isValidIdentifier,
	isValidObjectId,
	signDomainPayload,
	verifyDomainPayload,
	verifyQuorumSignatures,
} from "./crypto.js";
import { evaluateSourceEpochPruning, evaluateSourceRangePruning } from "./pruning-guard.js";
import {
	type AuthorityChain,
	type DestinationNonRedemptionAttestation,
	type DestinationRedemptionReceipt,
	type ObjectTrustPin,
	type ObservedAuthorityHandoff,
	type PruningGuardDecision,
	type SagaReservationRecord,
	SHARDING_DOMAINS,
	type SignedRequesterAbort,
	type TransferCert,
	type TransferReservation,
	type VerifiedAuthorityState,
} from "./types.js";

/**
 * Cross-object conservation saga (Track S, S3): `reserve / redeem / finalize / abort`.
 *
 * Why the source never aborts on its own clock. Once a reserve is sealed, a TransferCert can exist, and the
 * source cannot know whether the destination has redeemed it or will redeem it later. Releasing the escrow on a
 * local TTL would therefore leave two spendable instances. The race is decided in exactly one place instead:
 * the destination's durable `(srcObjectId, nonce)` ledger, where a key is either redeemed or tombstoned and
 * never both. `expiryEpoch` only says when it is reasonable to ASK the destination for a tombstone. If the
 * destination cannot answer, the asset stays in escrow: conservation beats liveness.
 *
 * Durability rule for callers. Transitions mutate the given state in memory. The new state MUST be persisted
 * (`serialize*`) before any certificate, receipt, attestation or acknowledgement it produced leaves the process.
 * An attestation that outlives a crash its tombstone did not survive breaks I4.
 *
 * Peer authority memory. An authority chain carries no proof that it is complete, so a retired authority can present
 * one that omits its own replacement. Each shard therefore remembers every handoff it has seen proven for a peer
 * (`observedPeerHandoffs`), and refuses a chain that omits or contradicts one at an epoch it governs.
 *
 * An object that is both a source and a destination MUST keep one memory for both halves. Otherwise a handoff proven
 * while redeeming is unknown to the source half, which then accepts the retired authority's non-redemption
 * attestation and releases an escrow the peer may already have redeemed. Pass the same `observedPeerHandoffs` map to
 * both halves when creating or restoring them, or link existing ones with `syncObservedPeerHandoffs`.
 *
 * Trust boundary. A destination quorum that signs both a receipt and an attestation for one key, or a retired
 * quorum that back-dates `dstEpoch` to before its replacement, is a faulty authority. Signatures alone cannot expose
 * that to the source.
 */

const REQUESTER_ABORT_KIND = "ts-drp-saga-requester-abort";
const NON_REDEMPTION_KIND = "ts-drp-saga-non-redemption";
const REDEMPTION_RECEIPT_KIND = "ts-drp-saga-redemption-receipt";
const SOURCE_SNAPSHOT_KIND = "ts-drp-saga-source-snapshot";
const DESTINATION_SNAPSHOT_KIND = "ts-drp-saga-destination-snapshot";

/**
 * Settlement ledgers are never pruned, so the codec's default item limit (counted over the whole snapshot when
 * decoding) would reject a snapshot this module wrote once it held some 30,000 transfers. An item takes at least one
 * byte, and with this limit the byte limit is reached first; that one also binds when the snapshot is written.
 */
const SNAPSHOT_LIMITS = { maxBytes: 256 * 1024 * 1024, maxItems: 64_000_000 } as const;
/** Most entries one JavaScript `Set` can hold, so no live shard can have more epochs than this. */
const MAX_SNAPSHOT_EPOCHS = 2 ** 24;

export type SagaCheck = Readonly<{ readonly ok: true }> | Readonly<{ readonly ok: false; readonly reason: string }>;

function isEpoch(value: unknown): value is number {
	return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function isRecord(value: unknown): boolean {
	return typeof value === "object" && value !== null;
}

function compareStrings(a: string, b: string): number {
	return a < b ? -1 : a > b ? 1 : 0;
}

// --- Peer authority memory ------------------------------------------------------------------------------------

interface PeerAuthorityMemory {
	/** Handoffs proven for each peer, by peer `objectId`, oldest first. Never pruned. */
	readonly observedPeerHandoffs: ObservedPeerHandoffs;
}

/** Records the handoffs of a chain that has passed verification, including against what was already observed. */
function rememberPeerHandoffs(state: PeerAuthorityMemory, peerObjectId: string, chain: AuthorityChain): void {
	const merged = mergeObservedAuthorityHandoffs(state.observedPeerHandoffs.get(peerObjectId) ?? [], chain);
	if (merged.length > 0) state.observedPeerHandoffs.set(peerObjectId, merged);
}

/** Handoffs proven for each peer, by peer `objectId`. One map may be shared by the two halves of an object. */
export type ObservedPeerHandoffs = Map<string, readonly ObservedAuthorityHandoff[]>;

/** The longer of two handoff histories. One must be a prefix of the other: no honest chain has two histories. */
function longerHistory(
	peerObjectId: string,
	a: readonly ObservedAuthorityHandoff[],
	b: readonly ObservedAuthorityHandoff[]
): readonly ObservedAuthorityHandoff[] {
	const [shorter, longer] = a.length <= b.length ? [a, b] : [b, a];
	const agrees = shorter.every((handoff, i) => {
		const other = longer[i];
		return (
			other !== undefined &&
			handoff.fromAuthorityEpoch === other.fromAuthorityEpoch &&
			handoff.effectiveEpoch === other.effectiveEpoch &&
			handoff.previousAuthorityDigest === other.previousAuthorityDigest &&
			handoff.nextAuthorityDigest === other.nextAuthorityDigest
		);
	});
	if (!agrees) throw new TypeError(`observed authority handoffs of ${peerObjectId} contradict each other`);
	return longer;
}

/** Adds everything `from` remembers to `into`, or throws and changes nothing if the two contradict each other. */
function mergePeerHandoffs(into: ObservedPeerHandoffs, from: ObservedPeerHandoffs): void {
	const merged = [...from].map(
		([peerObjectId, handoffs]) =>
			[peerObjectId, longerHistory(peerObjectId, into.get(peerObjectId) ?? [], handoffs)] as const
	);
	for (const [peerObjectId, handoffs] of merged) into.set(peerObjectId, handoffs);
}

function sharedPeerHandoffs(shared: ObservedPeerHandoffs | undefined, ownObjectId: string): ObservedPeerHandoffs {
	if (shared === undefined) return new Map();
	if (!(shared instanceof Map) || shared.has(ownObjectId)) throw new TypeError("invalid observedPeerHandoffs");
	return shared;
}

/**
 * Links the source and destination halves of one object: both keep what either has observed, in one shared map, so
 * whatever one half learns from now on binds the other at once. Linking is not part of a snapshot; repeat it after
 * restoring the halves, or restore both with the same `observedPeerHandoffs`.
 * @param source - Source half.
 * @param destination - Destination half of the same object.
 * @throws {TypeError} When the halves belong to different objects or remember contradictory handoffs. Neither half
 * is changed then.
 */
export function syncObservedPeerHandoffs(source: SourceSagaShardState, destination: DestinationSagaShardState): void {
	if (source.objectId !== destination.objectId) throw new TypeError("saga halves belong to different objects");
	if (source.observedPeerHandoffs === destination.observedPeerHandoffs) return;
	mergePeerHandoffs(source.observedPeerHandoffs, destination.observedPeerHandoffs);
	// Read-only for callers: replacing the map by hand would unlink the halves.
	(destination as { observedPeerHandoffs: ObservedPeerHandoffs }).observedPeerHandoffs = source.observedPeerHandoffs;
}

// --- Reservation identity -------------------------------------------------------------------------------------

function copyReservation(reservation: TransferReservation): TransferReservation {
	return {
		assetId: reservation.assetId,
		srcObjectId: reservation.srcObjectId,
		dstObjectId: reservation.dstObjectId,
		owner: reservation.owner,
		recipient: reservation.recipient,
		nonce: reservation.nonce,
		ttlEpochs: reservation.ttlEpochs,
		...(reservation.metadataDigest !== undefined ? { metadataDigest: reservation.metadataDigest } : {}),
	};
}

function reservationError(reservation: TransferReservation): string | null {
	if (!isValidIdentifier(reservation.assetId)) return "invalid-asset-id";
	if (!isValidObjectId(reservation.srcObjectId)) return "invalid-src-object-id";
	if (!isValidObjectId(reservation.dstObjectId)) return "invalid-dst-object-id";
	if (reservation.srcObjectId === reservation.dstObjectId) return "src-equals-dst";
	if (!isValidIdentifier(reservation.owner)) return "invalid-owner";
	if (!isValidIdentifier(reservation.recipient)) return "invalid-recipient";
	if (!isValidIdentifier(reservation.nonce)) return "invalid-nonce";
	if (!Number.isSafeInteger(reservation.ttlEpochs) || reservation.ttlEpochs < 1) return "invalid-ttl-epochs";
	if (reservation.metadataDigest !== undefined && !isDigestHex(reservation.metadataDigest)) {
		return "invalid-metadata-digest";
	}
	return null;
}

/** Canonical digest identifying a transfer reservation; an absent `metadataDigest` is omitted from the preimage. */
export function sagaReservationDigest(reservation: TransferReservation): string {
	return canonicalDomainHashHex(SHARDING_DOMAINS.transferReservation, copyReservation(reservation));
}

/** Destination ledger key `(srcObjectId, nonce)`. Neither identifier alphabet contains NUL, so it is injective. */
export function sagaTransferKey(srcObjectId: string, nonce: string): string {
	return `${srcObjectId}\0${nonce}`;
}

// --- Requester abort ------------------------------------------------------------------------------------------

function requesterAbortPayload(abort: Omit<SignedRequesterAbort, "signature">): Record<string, unknown> {
	return {
		kind: abort.kind,
		version: abort.version,
		srcObjectId: abort.srcObjectId,
		dstObjectId: abort.dstObjectId,
		assetId: abort.assetId,
		nonce: abort.nonce,
		reservationDigest: abort.reservationDigest,
		requesterId: abort.requesterId,
	};
}

/** Signs the reservation owner's request to cancel a reserve whose epoch has not sealed yet. */
export function signRequesterAbort(input: {
	readonly reservation: TransferReservation;
	readonly secretKey: Uint8Array;
}): SignedRequesterAbort {
	const reservation = copyReservation(input.reservation);
	const error = reservationError(reservation);
	if (error !== null) throw new TypeError(`invalid reservation: ${error}`);
	const unsigned: Omit<SignedRequesterAbort, "signature"> = {
		kind: REQUESTER_ABORT_KIND,
		version: 1,
		srcObjectId: reservation.srcObjectId,
		dstObjectId: reservation.dstObjectId,
		assetId: reservation.assetId,
		nonce: reservation.nonce,
		reservationDigest: sagaReservationDigest(reservation),
		requesterId: reservation.owner,
	};
	return {
		...unsigned,
		signature: signDomainPayload(SHARDING_DOMAINS.sagaAbort, requesterAbortPayload(unsigned), input.secretKey),
	};
}

/**
 * Verifies a requester abort against the reservation it names. Never throws.
 * `ownerPublicKey` must come from the source object's own ACL for `reservation.owner`, never from the message.
 */
export function verifyRequesterAbort(
	abort: SignedRequesterAbort,
	reservation: TransferReservation,
	ownerPublicKey: Uint8Array
): SagaCheck {
	try {
		return checkRequesterAbort(abort, reservation, ownerPublicKey);
	} catch {
		return { ok: false, reason: "malformed-requester-abort" };
	}
}

function checkRequesterAbort(
	abort: SignedRequesterAbort,
	reservation: TransferReservation,
	ownerPublicKey: Uint8Array
): SagaCheck {
	if (!isRecord(abort) || abort.kind !== REQUESTER_ABORT_KIND || abort.version !== 1) {
		return { ok: false, reason: "invalid-requester-abort-header" };
	}
	if (!isRecord(reservation)) return { ok: false, reason: "invalid-reservation" };
	if (abort.requesterId !== reservation.owner) return { ok: false, reason: "requester-is-not-owner" };
	if (
		abort.srcObjectId !== reservation.srcObjectId ||
		abort.dstObjectId !== reservation.dstObjectId ||
		abort.assetId !== reservation.assetId ||
		abort.nonce !== reservation.nonce ||
		abort.reservationDigest !== sagaReservationDigest(reservation)
	) {
		return { ok: false, reason: "requester-abort-reservation-mismatch" };
	}
	return verifyDomainPayload(SHARDING_DOMAINS.sagaAbort, requesterAbortPayload(abort), abort.signature, ownerPublicKey)
		? { ok: true }
		: { ok: false, reason: "invalid-requester-signature" };
}

// --- Destination-certified outcomes ---------------------------------------------------------------------------

type DestinationProof = DestinationNonRedemptionAttestation | DestinationRedemptionReceipt;

const DESTINATION_PROOF_DOMAINS = {
	[NON_REDEMPTION_KIND]: SHARDING_DOMAINS.sagaNonRedemption,
	[REDEMPTION_RECEIPT_KIND]: SHARDING_DOMAINS.sagaFinalize,
} as const satisfies Record<DestinationProof["kind"], string>;

export interface DestinationProofMintInput {
	readonly reservation: TransferReservation;
	readonly dstEpoch: number;
	readonly dstAuthorityChain: AuthorityChain;
	readonly signers: readonly SignerKeyMaterial[];
}

export type DestinationProofVerifyResult =
	| Readonly<{ readonly ok: true; readonly authority: VerifiedAuthorityState }>
	| Readonly<{ readonly ok: false; readonly reason: string }>;

type DestinationProofBody<Kind extends DestinationProof["kind"]> = Omit<
	DestinationProof,
	"kind" | "signatures" | "dstAuthorityChain"
> & { readonly kind: Kind };

function destinationProofPayload(proof: DestinationProofBody<DestinationProof["kind"]>): Record<string, unknown> {
	return {
		kind: proof.kind,
		version: proof.version,
		srcObjectId: proof.srcObjectId,
		dstObjectId: proof.dstObjectId,
		assetId: proof.assetId,
		nonce: proof.nonce,
		reservationDigest: proof.reservationDigest,
		dstEpoch: proof.dstEpoch,
		authorityEpoch: proof.authorityEpoch,
		authorityDigest: proof.authorityDigest,
	};
}

function mintDestinationProof<Kind extends DestinationProof["kind"]>(
	kind: Kind,
	input: DestinationProofMintInput
): DestinationProofBody<Kind> & Pick<DestinationProof, "signatures" | "dstAuthorityChain"> {
	const reservation = copyReservation(input.reservation);
	const error = reservationError(reservation);
	if (error !== null) throw new TypeError(`invalid reservation: ${error}`);
	const chain = input.dstAuthorityChain;
	if (chain.pin.objectId !== reservation.dstObjectId) {
		throw new TypeError("destination authority chain does not belong to the reservation's destination");
	}
	const resolved = verifyAuthorityChain(chain, chain.pin, input.dstEpoch);
	if (!resolved.ok) throw new TypeError(`destination authority chain is invalid: ${resolved.reason}`);
	const body: DestinationProofBody<Kind> = {
		kind,
		version: 1,
		srcObjectId: reservation.srcObjectId,
		dstObjectId: reservation.dstObjectId,
		assetId: reservation.assetId,
		nonce: reservation.nonce,
		reservationDigest: sagaReservationDigest(reservation),
		dstEpoch: input.dstEpoch,
		authorityEpoch: resolved.state.authorityEpoch,
		authorityDigest: resolved.state.authorityDigest,
	};
	const domain = DESTINATION_PROOF_DOMAINS[kind];
	const payload = destinationProofPayload(body);
	const signatures = input.signers.map((signer) => ({
		signerId: signer.signerId,
		signature: signDomainPayload(domain, payload, signer.secretKey),
	}));
	const quorum = verifyQuorumSignatures(domain, payload, signatures, resolved.state.authority);
	if (!quorum.ok) throw new TypeError(`destination quorum is invalid: ${quorum.reason}`);
	return { ...body, signatures, dstAuthorityChain: chain };
}

function verifyDestinationProof(
	kind: DestinationProof["kind"],
	proof: DestinationProof,
	reservation: TransferReservation,
	pinnedDstTrust: ObjectTrustPin,
	observedHandoffs?: readonly ObservedAuthorityHandoff[]
): DestinationProofVerifyResult {
	try {
		return checkDestinationProof(kind, proof, reservation, pinnedDstTrust, observedHandoffs);
	} catch {
		// Proofs arrive from the network; a structurally malformed one is a rejection, not a crash.
		return { ok: false, reason: "malformed-destination-proof" };
	}
}

function checkDestinationProof(
	kind: DestinationProof["kind"],
	proof: DestinationProof,
	reservation: TransferReservation,
	pinnedDstTrust: ObjectTrustPin,
	observedHandoffs: readonly ObservedAuthorityHandoff[] | undefined
): DestinationProofVerifyResult {
	if (!isRecord(proof) || proof.kind !== kind || proof.version !== 1) {
		return { ok: false, reason: "invalid-destination-proof-header" };
	}
	if (!isRecord(reservation)) return { ok: false, reason: "invalid-reservation" };
	if (!isRecord(pinnedDstTrust) || pinnedDstTrust.objectId !== reservation.dstObjectId) {
		return { ok: false, reason: "pinned-trust-is-not-the-destination" };
	}
	if (
		proof.srcObjectId !== reservation.srcObjectId ||
		proof.dstObjectId !== reservation.dstObjectId ||
		proof.assetId !== reservation.assetId ||
		proof.nonce !== reservation.nonce ||
		proof.reservationDigest !== sagaReservationDigest(reservation)
	) {
		return { ok: false, reason: "destination-proof-reservation-mismatch" };
	}
	const resolved = verifyAuthorityChain(proof.dstAuthorityChain, pinnedDstTrust, proof.dstEpoch, observedHandoffs);
	if (!resolved.ok) return { ok: false, reason: `authority-chain-invalid:${resolved.reason}` };
	if (proof.authorityEpoch !== resolved.state.authorityEpoch) return { ok: false, reason: "authority-epoch-mismatch" };
	if (proof.authorityDigest !== resolved.state.authorityDigest) {
		return { ok: false, reason: "authority-digest-mismatch" };
	}
	const quorum = verifyQuorumSignatures(
		DESTINATION_PROOF_DOMAINS[kind],
		destinationProofPayload(proof),
		proof.signatures,
		resolved.state.authority
	);
	if (!quorum.ok) return { ok: false, reason: `quorum-invalid:${quorum.reason}` };
	return { ok: true, authority: resolved.state };
}

/**
 * Signs a non-redemption attestation with the authority governing `dstEpoch`.
 * This is the raw signer and does not consult a ledger. A destination shard must issue attestations through
 * `destinationRecordNonRedemptionAndAttest`, which records the tombstone the attestation promises.
 */
export function mintDestinationNonRedemptionAttestation(
	input: DestinationProofMintInput
): DestinationNonRedemptionAttestation {
	return mintDestinationProof(NON_REDEMPTION_KIND, input);
}

/**
 * Verifies a non-redemption attestation for `reservation` against the pinned destination trust root. Never throws.
 * `observedHandoffs` are the destination handoffs the caller already knows; without them, a retired authority that
 * omits its own replacement cannot be told apart from the current one.
 */
export function verifyDestinationNonRedemptionAttestation(
	attestation: DestinationNonRedemptionAttestation,
	reservation: TransferReservation,
	pinnedDstTrust: ObjectTrustPin,
	observedHandoffs?: readonly ObservedAuthorityHandoff[]
): DestinationProofVerifyResult {
	return verifyDestinationProof(NON_REDEMPTION_KIND, attestation, reservation, pinnedDstTrust, observedHandoffs);
}

/**
 * Signs a redemption receipt with the authority governing `dstEpoch`.
 * This is the raw signer; a destination shard must issue receipts through `destinationMintRedemptionReceipt`.
 */
export function mintDestinationRedemptionReceipt(input: DestinationProofMintInput): DestinationRedemptionReceipt {
	return mintDestinationProof(REDEMPTION_RECEIPT_KIND, input);
}

/**
 * Verifies a redemption receipt for `reservation` against the pinned destination trust root. Never throws.
 * `observedHandoffs` has the same role as in `verifyDestinationNonRedemptionAttestation`.
 */
export function verifyDestinationRedemptionReceipt(
	receipt: DestinationRedemptionReceipt,
	reservation: TransferReservation,
	pinnedDstTrust: ObjectTrustPin,
	observedHandoffs?: readonly ObservedAuthorityHandoff[]
): DestinationProofVerifyResult {
	return verifyDestinationProof(REDEMPTION_RECEIPT_KIND, receipt, reservation, pinnedDstTrust, observedHandoffs);
}

// --- Source shard ---------------------------------------------------------------------------------------------

export interface SourceSagaShardState extends PeerAuthorityMemory {
	readonly objectId: string;
	/** Spendable assets and their owner. */
	readonly activeAssets: Map<string, string>;
	/** Unreconciled reserves by reservation digest; every record has `phase: "reserved"`. */
	readonly escrowedReservations: Map<string, SagaReservationRecord>;
	/** Finalized and aborted reserves by reservation digest. */
	readonly terminalReservations: Map<string, SagaReservationRecord>;
	/** Every nonce ever reserved. Never pruned: reusing one could revive an old certificate or tombstone. */
	readonly usedNonces: Set<string>;
	currentEpoch: number;
	readonly sealedEpochs: Set<number>;
	readonly prunedEpochs: Set<number>;
}

export type SourceReserveResult =
	| Readonly<{ readonly ok: true; readonly record: SagaReservationRecord }>
	| Readonly<{ readonly ok: false; readonly reason: string }>;

export type SourceSettleResult =
	| Readonly<{
			readonly ok: true;
			/** `already-*` means the reserve was terminal and nothing changed; the evidence was not re-verified. */
			readonly status: "finalized" | "already-finalized" | "aborted" | "already-aborted";
			readonly record: SagaReservationRecord;
	  }>
	| Readonly<{ readonly ok: false; readonly reason: string }>;

export type SourceCompactionResult =
	| Readonly<{ readonly ok: true; readonly prunedEpochs: readonly number[] }>
	| Readonly<{ readonly ok: false; readonly reason: "epoch-not-sealed" }>
	| Readonly<{
			readonly ok: false;
			readonly reason: "unreconciled-reserve-in-epoch";
			readonly decision: Extract<PruningGuardDecision, { readonly allowPrune: false }>;
	  }>;

export interface SourceAbortInput {
	readonly reservationDigest: string;
	/** Required while the reserve is unsealed. Never sufficient once its epoch has sealed. */
	readonly requesterAbort?: SignedRequesterAbort;
	/** Key of `reservation.owner`, resolved from the source object's ACL and never from the message. */
	readonly ownerPublicKey?: Uint8Array;
	/** Required once the reserve's epoch has sealed. */
	readonly nonRedemption?: DestinationNonRedemptionAttestation;
	readonly pinnedDstTrust?: ObjectTrustPin;
}

/**
 * Creates a source shard holding `assets` as spendable `[assetId, owner]` pairs. Give it the same
 * `observedPeerHandoffs` map as the object's destination half, if it has one.
 */
export function createSourceSagaShard(input: {
	readonly objectId: string;
	readonly assets?: Iterable<readonly [assetId: string, owner: string]>;
	readonly currentEpoch?: number;
	readonly observedPeerHandoffs?: ObservedPeerHandoffs;
}): SourceSagaShardState {
	const currentEpoch = input.currentEpoch ?? 0;
	if (!isValidObjectId(input.objectId)) throw new TypeError("invalid objectId");
	if (!isEpoch(currentEpoch)) throw new TypeError("invalid currentEpoch");
	return {
		objectId: input.objectId,
		activeAssets: assetMap(input.assets ?? []),
		escrowedReservations: new Map(),
		terminalReservations: new Map(),
		usedNonces: new Set(),
		currentEpoch,
		sealedEpochs: new Set(),
		prunedEpochs: new Set(),
		observedPeerHandoffs: sharedPeerHandoffs(input.observedPeerHandoffs, input.objectId),
	};
}

function assetMap(assets: Iterable<readonly [string, string]>): Map<string, string> {
	const map = new Map<string, string>();
	for (const [assetId, owner] of assets) {
		if (!isValidIdentifier(assetId)) throw new TypeError("invalid assetId");
		if (!isValidIdentifier(owner)) throw new TypeError("invalid asset owner");
		if (map.has(assetId)) throw new TypeError(`duplicate asset ${assetId}`);
		map.set(assetId, owner);
	}
	return map;
}

/** All reservation records of a source shard, unreconciled first. */
export function sourceReservations(state: SourceSagaShardState): readonly SagaReservationRecord[] {
	return [...state.escrowedReservations.values(), ...state.terminalReservations.values()];
}

/** `reserve`: moves an owned asset from spendable to escrow in the current, still unsealed epoch. */
export function sourceReserveAsset(
	state: SourceSagaShardState,
	reservation: TransferReservation,
	opRef: string
): SourceReserveResult {
	const copy = copyReservation(reservation);
	const error = reservationError(copy);
	if (error !== null) return { ok: false, reason: error };
	if (copy.srcObjectId !== state.objectId) return { ok: false, reason: "wrong-source-object" };
	// The S2 op leaf admits identifiers only; a longer reference could be reserved but never certified.
	if (!isValidIdentifier(opRef)) return { ok: false, reason: "invalid-op-ref" };
	const expiryEpoch = state.currentEpoch + copy.ttlEpochs;
	if (!Number.isSafeInteger(expiryEpoch)) return { ok: false, reason: "invalid-ttl-epochs" };
	if (state.usedNonces.has(copy.nonce)) return { ok: false, reason: "duplicate-nonce" };
	const owner = state.activeAssets.get(copy.assetId);
	if (owner === undefined) return { ok: false, reason: "asset-not-active" };
	if (owner !== copy.owner) return { ok: false, reason: "owner-mismatch" };

	const record: SagaReservationRecord = {
		reservation: copy,
		reservationDigest: sagaReservationDigest(copy),
		reserveEpoch: state.currentEpoch,
		expiryEpoch,
		phase: "reserved",
		opRef,
	};
	state.activeAssets.delete(copy.assetId);
	state.usedNonces.add(copy.nonce);
	state.escrowedReservations.set(record.reservationDigest, record);
	return { ok: true, record };
}

/**
 * Seals the current epoch and opens the next one.
 *
 * `sealedReservations` is the ONLY set a TransferCert may be minted from. A reserve cancelled before the seal is
 * not in it, and its op leaf must also be left out of the op Merkle root the seal commits to. Otherwise an
 * inclusion proof for the cancelled reserve would verify while its asset is already spendable again.
 */
export function sourceSealEpoch(state: SourceSagaShardState): {
	readonly sealedEpoch: number;
	readonly sealedReservations: readonly SagaReservationRecord[];
} {
	const sealedEpoch = state.currentEpoch;
	if (!Number.isSafeInteger(sealedEpoch + 1)) throw new RangeError("epoch overflow");
	const sealedReservations: SagaReservationRecord[] = [];
	for (const [digest, record] of state.escrowedReservations) {
		if (record.sealedAtEpoch !== undefined) continue;
		const sealed: SagaReservationRecord = { ...record, sealedAtEpoch: sealedEpoch };
		state.escrowedReservations.set(digest, sealed);
		sealedReservations.push(sealed);
	}
	state.sealedEpochs.add(sealedEpoch);
	state.currentEpoch = sealedEpoch + 1;
	return { sealedEpoch, sealedReservations };
}

/**
 * Sealed reserves past their TTL. Expiry releases nothing: it lists the transfers for which the source should now
 * ask the destination for a non-redemption attestation (or a receipt, if it did redeem).
 */
export function sourceExpiredReservations(state: SourceSagaShardState): readonly SagaReservationRecord[] {
	return [...state.escrowedReservations.values()].filter(
		(record) => record.sealedAtEpoch !== undefined && state.currentEpoch >= record.expiryEpoch
	);
}

function settle(
	state: SourceSagaShardState,
	record: SagaReservationRecord,
	phase: "finalized" | "aborted"
): SourceSettleResult {
	const settled: SagaReservationRecord = { ...record, phase };
	state.escrowedReservations.delete(record.reservationDigest);
	state.terminalReservations.set(record.reservationDigest, settled);
	if (phase === "aborted") state.activeAssets.set(record.reservation.assetId, record.reservation.owner);
	return { ok: true, status: phase, record: settled };
}

/** `finalize`: retires the escrow after the destination certified that it redeemed the transfer. */
export function sourceFinalizeReservation(
	state: SourceSagaShardState,
	receipt: DestinationRedemptionReceipt,
	pinnedDstTrust: ObjectTrustPin
): SourceSettleResult {
	if (!isRecord(receipt)) return { ok: false, reason: "invalid-destination-proof-header" };
	const terminal = state.terminalReservations.get(receipt.reservationDigest);
	if (terminal !== undefined) {
		return terminal.phase === "finalized"
			? { ok: true, status: "already-finalized", record: terminal }
			: { ok: false, reason: "already-aborted" };
	}
	const record = state.escrowedReservations.get(receipt.reservationDigest);
	if (record === undefined) return { ok: false, reason: "unknown-reservation" };
	if (record.sealedAtEpoch === undefined) return { ok: false, reason: "reserve-epoch-not-sealed" };
	const { dstObjectId } = record.reservation;
	const verified = verifyDestinationRedemptionReceipt(
		receipt,
		record.reservation,
		pinnedDstTrust,
		state.observedPeerHandoffs.get(dstObjectId)
	);
	if (!verified.ok) return verified;
	rememberPeerHandoffs(state, dstObjectId, receipt.dstAuthorityChain);
	return settle(state, record, "finalized");
}

/**
 * `abort`: returns an escrowed asset to its owner.
 *
 * - Before the reserve's epoch seals, the owner's signed abort suffices: no certificate exists or can exist.
 * - After it seals, only a destination non-redemption attestation suffices. A requester abort may accompany it but
 *   carries no weight, because the owner cannot promise what the destination will do with the certificate.
 */
export function sourceAbortReservation(state: SourceSagaShardState, input: SourceAbortInput): SourceSettleResult {
	const terminal = state.terminalReservations.get(input.reservationDigest);
	if (terminal !== undefined) {
		return terminal.phase === "aborted"
			? { ok: true, status: "already-aborted", record: terminal }
			: { ok: false, reason: "already-finalized" };
	}
	const record = state.escrowedReservations.get(input.reservationDigest);
	if (record === undefined) return { ok: false, reason: "unknown-reservation" };

	if (record.sealedAtEpoch === undefined) {
		if (input.requesterAbort === undefined || input.ownerPublicKey === undefined) {
			return { ok: false, reason: "requester-abort-required" };
		}
		const verified = verifyRequesterAbort(input.requesterAbort, record.reservation, input.ownerPublicKey);
		if (!verified.ok) return verified;
		return settle(state, record, "aborted");
	}

	if (input.nonRedemption === undefined || input.pinnedDstTrust === undefined) {
		return { ok: false, reason: "destination-non-redemption-required" };
	}
	const { dstObjectId } = record.reservation;
	const verified = verifyDestinationNonRedemptionAttestation(
		input.nonRedemption,
		record.reservation,
		input.pinnedDstTrust,
		state.observedPeerHandoffs.get(dstObjectId)
	);
	if (!verified.ok) return verified;
	rememberPeerHandoffs(state, dstObjectId, input.nonRedemption.dstAuthorityChain);
	return settle(state, record, "aborted");
}

/** Pruning-guard decision for one source epoch, over all of the shard's reservations. */
export function sourceCanPruneEpoch(state: SourceSagaShardState, epoch: number): PruningGuardDecision {
	return evaluateSourceEpochPruning(sourceReservations(state), epoch);
}

/**
 * Prunes every sealed epoch up to and including `upToEpoch`, or nothing at all if any of them holds an
 * unreconciled reserve. Nonces and settlement records are snapshot state and survive.
 */
export function sourceCompactUpToEpoch(state: SourceSagaShardState, upToEpoch: number): SourceCompactionResult {
	if (!isEpoch(upToEpoch)) throw new TypeError("upToEpoch must be a non-negative safe integer");
	if (upToEpoch >= state.currentEpoch) return { ok: false, reason: "epoch-not-sealed" };
	// Over the whole range, not per sealed epoch: a reserve whose epoch is missing from `sealedEpochs` blocks as well.
	const decision = evaluateSourceRangePruning(sourceReservations(state), 0, upToEpoch);
	if (!decision.allowPrune) return { ok: false, reason: decision.reason, decision };
	const candidates = [...state.sealedEpochs]
		.filter((epoch) => epoch <= upToEpoch && !state.prunedEpochs.has(epoch))
		.sort((a, b) => a - b);
	for (const epoch of candidates) state.prunedEpochs.add(epoch);
	return { ok: true, prunedEpochs: candidates };
}

// --- Destination shard ----------------------------------------------------------------------------------------

export interface DestinationRedemptionEntry {
	readonly reservation: TransferReservation;
	readonly redeemedAtEpoch: number;
	readonly reservationDigest: string;
}

export interface DestinationTombstone {
	readonly reservationDigest: string;
	readonly tombstonedAtEpoch: number;
}

export interface DestinationSagaShardState extends PeerAuthorityMemory {
	readonly objectId: string;
	readonly ownedAssets: Map<string, string>;
	/** Redeemed transfers by `sagaTransferKey`. Never pruned; disjoint from `nonRedemptionTombstones`. */
	readonly redeemedByKey: Map<string, DestinationRedemptionEntry>;
	/** Transfers this shard promised never to redeem, by `sagaTransferKey`. Never pruned. */
	readonly nonRedemptionTombstones: Map<string, DestinationTombstone>;
	currentEpoch: number;
	/** Highest epoch whose history has been pruned, or -1. */
	prunedUpToEpoch: number;
}

/** A transfer whose source seal, inclusion proof and authority chain have been verified (S2). */
export interface VerifiedTransferPayload {
	readonly reservation: TransferReservation;
	readonly reservationDigest: string;
	readonly srcEpoch: number;
	readonly verifiedSourceAuthority: VerifiedAuthorityState;
	/**
	 * Verified chain that `verifiedSourceAuthority` was resolved from; `cert.authorityChain` when left out. The shard
	 * learns the source's handoffs from it. A payload without a chain teaches nothing, but is still checked.
	 */
	readonly sourceAuthorityChain?: AuthorityChain;
	/** The certificate the payload was taken from. When present it must agree with the payload. */
	readonly cert?: TransferCert;
}

export type DestinationRedeemResult =
	| Readonly<{ readonly status: "redeemed" | "duplicate" }>
	| Readonly<{ readonly status: "rejected"; readonly reason: string }>;

export type DestinationAttestResult =
	| Readonly<{
			readonly ok: true;
			readonly attestation: DestinationNonRedemptionAttestation;
			readonly alreadyTombstoned: boolean;
	  }>
	| Readonly<{ readonly ok: false; readonly reason: string }>;

export type DestinationReceiptResult =
	| Readonly<{ readonly ok: true; readonly receipt: DestinationRedemptionReceipt }>
	| Readonly<{ readonly ok: false; readonly reason: string }>;

export type DestinationCompactionResult =
	| Readonly<{ readonly ok: true; readonly prunedUpToEpoch: number }>
	| Readonly<{ readonly ok: false; readonly reason: "epoch-not-sealed" }>;

/**
 * Creates a destination shard, optionally already holding `[assetId, owner]` pairs. Give it the same
 * `observedPeerHandoffs` map as the object's source half, if it has one.
 */
export function createDestinationSagaShard(input: {
	readonly objectId: string;
	readonly assets?: Iterable<readonly [assetId: string, owner: string]>;
	readonly currentEpoch?: number;
	readonly observedPeerHandoffs?: ObservedPeerHandoffs;
}): DestinationSagaShardState {
	const currentEpoch = input.currentEpoch ?? 0;
	if (!isValidObjectId(input.objectId)) throw new TypeError("invalid objectId");
	if (!isEpoch(currentEpoch)) throw new TypeError("invalid currentEpoch");
	return {
		objectId: input.objectId,
		ownedAssets: assetMap(input.assets ?? []),
		redeemedByKey: new Map(),
		nonRedemptionTombstones: new Map(),
		currentEpoch,
		prunedUpToEpoch: -1,
		observedPeerHandoffs: sharedPeerHandoffs(input.observedPeerHandoffs, input.objectId),
	};
}

/** The outcome the ledger already holds for a transfer, or null while the transfer is still open. */
function settledRedeemOutcome(
	state: DestinationSagaShardState,
	key: string,
	reservationDigest: string
): DestinationRedeemResult | null {
	if (state.nonRedemptionTombstones.has(key)) return { status: "rejected", reason: "tombstoned-non-redeemed" };
	const redeemed = state.redeemedByKey.get(key);
	if (redeemed === undefined) return null;
	return redeemed.reservationDigest === reservationDigest
		? { status: "duplicate" }
		: { status: "rejected", reason: "nonce-already-redeemed" };
}

/** Checks that a source chain is sound on its own and resolves to the authority the payload claims was verified. */
function sourceChainError(chain: AuthorityChain, authority: VerifiedAuthorityState, srcEpoch: number): string | null {
	let resolved: ReturnType<typeof verifyAuthorityChain>;
	try {
		resolved = verifyAuthorityChain(chain, chain.pin, srcEpoch);
	} catch {
		return "source-authority-chain-malformed";
	}
	if (!resolved.ok) return `source-authority-chain-invalid:${resolved.reason}`;
	return resolved.state.objectId === authority.objectId &&
		resolved.state.authorityEpoch === authority.authorityEpoch &&
		resolved.state.authorityDigest === authority.authorityDigest
		? null
		: "source-authority-mismatch";
}

/**
 * Checks a source authority against the handoffs observed for that source. The resolved authority alone shows whether
 * it was superseded at `srcEpoch`, so leaving the chain out of a payload does not avoid the check.
 */
function observedSourceAuthorityError(
	observed: readonly ObservedAuthorityHandoff[],
	authority: VerifiedAuthorityState,
	srcEpoch: number,
	chain: AuthorityChain | undefined
): string | null {
	if (chain !== undefined) return verifyObservedAuthorityHandoffs(chain, observed, srcEpoch);
	const governing = observed.filter((handoff) => handoff.effectiveEpoch <= srcEpoch).at(-1);
	if (governing === undefined || authority.authorityEpoch > governing.effectiveEpoch) return null;
	if (authority.authorityEpoch < governing.effectiveEpoch) return "authority-handoff-superseded";
	return authority.authorityDigest === governing.nextAuthorityDigest ? null : "authority-handoff-chain-fork";
}

/**
 * `redeem`: mints the asset at the destination, at most once per `(srcObjectId, nonce)`.
 *
 * The payload must already be verified, or `verifyCert` must verify it. The callback runs last, right before the
 * asset would be minted, so a duplicate or tombstoned delivery costs no signature checks. It is foreign code and may
 * call back into this shard, so every check that reads shard state is repeated after it returns.
 */
export function destinationRedeemVerifiedCert(
	state: DestinationSagaShardState,
	payload: VerifiedTransferPayload,
	verifyCert?: (payload: VerifiedTransferPayload) => SagaCheck
): DestinationRedeemResult {
	const reservation = copyReservation(payload.reservation);
	const error = reservationError(reservation);
	if (error !== null) return { status: "rejected", reason: error };
	if (reservation.dstObjectId !== state.objectId) return { status: "rejected", reason: "wrong-destination" };
	const digest = sagaReservationDigest(reservation);
	if (payload.reservationDigest !== digest) return { status: "rejected", reason: "reservation-digest-mismatch" };

	const { assetId, srcObjectId } = reservation;
	const key = sagaTransferKey(srcObjectId, reservation.nonce);
	const settled = settledRedeemOutcome(state, key, digest);
	if (settled !== null) return settled;

	const { cert, srcEpoch, verifiedSourceAuthority: authority } = payload;
	if (!isEpoch(srcEpoch)) return { status: "rejected", reason: "invalid-src-epoch" };
	if (authority.objectId !== srcObjectId || authority.authorityEpoch > srcEpoch) {
		return { status: "rejected", reason: "source-authority-mismatch" };
	}
	if (
		cert !== undefined &&
		(cert.srcObjectId !== srcObjectId || cert.epoch !== srcEpoch || cert.reservationDigest !== digest)
	) {
		return { status: "rejected", reason: "cert-payload-mismatch" };
	}
	// Only an absent chain falls back; a null one is malformed and must not pass as absent.
	const chain = payload.sourceAuthorityChain === undefined ? cert?.authorityChain : payload.sourceAuthorityChain;
	const chainError = chain === undefined ? null : sourceChainError(chain, authority, srcEpoch);
	if (chainError !== null) return { status: "rejected", reason: chainError };

	const refusal = (): string | null =>
		observedSourceAuthorityError(state.observedPeerHandoffs.get(srcObjectId) ?? [], authority, srcEpoch, chain) ??
		// A different transfer already put this asset here. Minting over it would hide a second instance.
		(state.ownedAssets.has(assetId) ? "asset-already-owned" : null);
	const refusedBefore = refusal();
	if (refusedBefore !== null) return { status: "rejected", reason: refusedBefore };

	if (verifyCert !== undefined) {
		const verified = verifyCert(payload);
		if (!verified.ok) return { status: "rejected", reason: `cert-invalid:${verified.reason}` };
		const settledMeanwhile = settledRedeemOutcome(state, key, digest);
		if (settledMeanwhile !== null) return settledMeanwhile;
		const refusedAfter = refusal();
		if (refusedAfter !== null) return { status: "rejected", reason: refusedAfter };
	}

	state.redeemedByKey.set(key, { reservation, redeemedAtEpoch: state.currentEpoch, reservationDigest: digest });
	state.ownedAssets.set(assetId, reservation.recipient);
	if (chain !== undefined) rememberPeerHandoffs(state, srcObjectId, chain);
	return { status: "redeemed" };
}

/**
 * Irrevocably refuses a transfer and certifies the refusal, unless the transfer was already redeemed.
 *
 * Repeating the call re-issues the attestation under the current authority. Persist the state before sending the
 * attestation: it is only true while the tombstone exists.
 */
export function destinationRecordNonRedemptionAndAttest(
	state: DestinationSagaShardState,
	input: Omit<DestinationProofMintInput, "dstEpoch">
): DestinationAttestResult {
	const reservation = copyReservation(input.reservation);
	const error = reservationError(reservation);
	if (error !== null) return { ok: false, reason: error };
	if (reservation.dstObjectId !== state.objectId) return { ok: false, reason: "wrong-destination" };
	const key = sagaTransferKey(reservation.srcObjectId, reservation.nonce);
	if (state.redeemedByKey.has(key)) return { ok: false, reason: "already-redeemed" };
	// Minting throws on an unusable quorum, before the tombstone is recorded.
	const attestation = mintDestinationNonRedemptionAttestation({ ...input, reservation, dstEpoch: state.currentEpoch });
	const alreadyTombstoned = state.nonRedemptionTombstones.has(key);
	if (!alreadyTombstoned) {
		state.nonRedemptionTombstones.set(key, {
			reservationDigest: attestation.reservationDigest,
			tombstonedAtEpoch: state.currentEpoch,
		});
	}
	return { ok: true, attestation, alreadyTombstoned };
}

/** Certifies a recorded redemption under the current authority; repeatable, so a lost receipt can be re-issued. */
export function destinationMintRedemptionReceipt(
	state: DestinationSagaShardState,
	input: {
		readonly srcObjectId: string;
		readonly nonce: string;
		readonly dstAuthorityChain: AuthorityChain;
		readonly signers: readonly SignerKeyMaterial[];
	}
): DestinationReceiptResult {
	const entry = state.redeemedByKey.get(sagaTransferKey(input.srcObjectId, input.nonce));
	if (entry === undefined) return { ok: false, reason: "not-redeemed" };
	const receipt = mintDestinationRedemptionReceipt({
		reservation: entry.reservation,
		dstEpoch: state.currentEpoch,
		dstAuthorityChain: input.dstAuthorityChain,
		signers: input.signers,
	});
	return { ok: true, receipt };
}

/** Seals the destination's current epoch and returns the new one. */
export function destinationAdvanceEpoch(state: DestinationSagaShardState): number {
	if (!Number.isSafeInteger(state.currentEpoch + 1)) throw new RangeError("epoch overflow");
	state.currentEpoch += 1;
	return state.currentEpoch;
}

/**
 * Prunes destination history up to and including `upToEpoch`. The redemption ledger and the tombstones are
 * snapshot-critical forever: certificates never expire, so forgetting either would let an old one be replayed.
 */
export function destinationCompactUpToEpoch(
	state: DestinationSagaShardState,
	upToEpoch: number
): DestinationCompactionResult {
	if (!isEpoch(upToEpoch)) throw new TypeError("upToEpoch must be a non-negative safe integer");
	if (upToEpoch >= state.currentEpoch) return { ok: false, reason: "epoch-not-sealed" };
	state.prunedUpToEpoch = Math.max(state.prunedUpToEpoch, upToEpoch);
	return { ok: true, prunedUpToEpoch: state.prunedUpToEpoch };
}

// --- Snapshots ------------------------------------------------------------------------------------------------

function fail(message: string): never {
	throw new TypeError(`invalid saga snapshot: ${message}`);
}

function readRecord(value: unknown, name: string): Record<string, unknown> {
	if (typeof value !== "object" || value === null || Array.isArray(value) || value instanceof Uint8Array) {
		return fail(`${name} is not a record`);
	}
	return value as Record<string, unknown>;
}

function readArray(value: unknown, name: string): readonly unknown[] {
	return Array.isArray(value) ? value : fail(`${name} is not an array`);
}

function readString(value: unknown, name: string): string {
	return typeof value === "string" ? value : fail(`${name} is not a string`);
}

function readEpoch(value: unknown, name: string): number {
	return isEpoch(value) ? value : fail(`${name} is not an epoch`);
}

function readUnique<T>(values: readonly T[], name: string): Set<T> {
	const set = new Set(values);
	return set.size === values.length ? set : fail(`${name} contains duplicates`);
}

function readAssets(value: unknown, name: string): Map<string, string> {
	return assetMap(
		readArray(value, name).map((entry) => {
			const pair = readArray(entry, name);
			if (pair.length !== 2) fail(`${name} entry is not a pair`);
			return [readString(pair[0], name), readString(pair[1], name)] as const;
		})
	);
}

function readReservation(value: unknown): TransferReservation {
	const reservation = copyReservation(readRecord(value, "reservation") as unknown as TransferReservation);
	const error = reservationError(reservation);
	return error === null ? reservation : fail(error);
}

function readSnapshot(bytes: Uint8Array, kind: string): Record<string, unknown> & { readonly objectId: string } {
	const root = readRecord(decodeCanonical(bytes, SNAPSHOT_LIMITS), "snapshot");
	if (root.kind !== kind || root.version !== 1) fail("unexpected kind or version");
	return isValidObjectId(root.objectId) ? { ...root, objectId: root.objectId } : fail("invalid objectId");
}

function encodeSnapshot(snapshot: Record<string, unknown>): Uint8Array {
	return encodeCanonical(snapshot, SNAPSHOT_LIMITS);
}

function sortedEntries<V>(map: ReadonlyMap<string, V>): [string, V][] {
	return [...map].sort(([a], [b]) => compareStrings(a, b));
}

/** Sorted, disjoint, non-adjacent closed intervals: the one shortest encoding of a set of epochs. */
function epochIntervals(epochs: ReadonlySet<number>): (readonly [start: number, end: number])[] {
	const intervals: [number, number][] = [];
	let prev = -Infinity;
	let sorted = true;
	for (const epoch of epochs) {
		if (epoch <= prev) {
			sorted = false;
			break;
		}
		prev = epoch;
		const last = intervals.at(-1);
		if (last !== undefined && last[1] + 1 === epoch) last[1] = epoch;
		else intervals.push([epoch, epoch]);
	}
	if (sorted) return intervals;
	intervals.length = 0;
	for (const epoch of [...epochs].sort((a, b) => a - b)) {
		const last = intervals.at(-1);
		if (last !== undefined && last[1] + 1 === epoch) last[1] = epoch;
		else intervals.push([epoch, epoch]);
	}
	return intervals;
}

function readEpochIntervals(value: unknown, name: string, currentEpoch: number): Set<number> {
	const intervals = readArray(value, name).map((entry) => {
		const pair = readArray(entry, `${name} interval`);
		if (pair.length !== 2) fail(`${name} interval is not a pair`);
		return [readEpoch(pair[0], name), readEpoch(pair[1], name)] as const;
	});
	let count = 0;
	let previousEnd = -2;
	for (const [start, end] of intervals) {
		if (start > end || start <= previousEnd + 1) fail(`${name} intervals are not sorted, disjoint and maximal`);
		if (end >= currentEpoch) fail(`${name} interval is not in the past`);
		previousEnd = end;
		count += end - start + 1;
		// Checked before expanding, so a few bytes cannot demand unbounded memory.
		if (count > MAX_SNAPSHOT_EPOCHS) fail(`${name} holds too many epochs`);
	}
	const epochs = new Set<number>();
	for (const [start, end] of intervals) for (let epoch = start; epoch <= end; epoch++) epochs.add(epoch);
	return epochs;
}

function encodePeerHandoffs(state: PeerAuthorityMemory): unknown {
	return sortedEntries(state.observedPeerHandoffs).map(([objectId, handoffs]) => ({
		objectId,
		handoffs: handoffs.map((handoff) => ({
			fromAuthorityEpoch: handoff.fromAuthorityEpoch,
			effectiveEpoch: handoff.effectiveEpoch,
			previousAuthorityDigest: handoff.previousAuthorityDigest,
			nextAuthorityDigest: handoff.nextAuthorityDigest,
		})),
	}));
}

function readPeerHandoffs(value: unknown, ownObjectId: string): ObservedPeerHandoffs {
	const peers: ObservedPeerHandoffs = new Map();
	for (const entry of readArray(value, "observedPeerHandoffs")) {
		const raw = readRecord(entry, "observed peer");
		const { objectId } = raw;
		if (!isValidObjectId(objectId) || objectId === ownObjectId || peers.has(objectId)) {
			return fail("observed peer objectId");
		}
		const handoffs: ObservedAuthorityHandoff[] = [];
		for (const item of readArray(raw.handoffs, "observed handoffs")) {
			const link = readRecord(item, "observed handoff");
			const fromAuthorityEpoch = readEpoch(link.fromAuthorityEpoch, "observed handoff fromAuthorityEpoch");
			const effectiveEpoch = readEpoch(link.effectiveEpoch, "observed handoff effectiveEpoch");
			const { previousAuthorityDigest, nextAuthorityDigest } = link;
			if (!isDigestHex(previousAuthorityDigest) || !isDigestHex(nextAuthorityDigest)) {
				return fail("observed handoff digest");
			}
			const previous = handoffs.at(-1);
			if (
				effectiveEpoch <= fromAuthorityEpoch ||
				(previous !== undefined &&
					(fromAuthorityEpoch !== previous.effectiveEpoch || previousAuthorityDigest !== previous.nextAuthorityDigest))
			) {
				fail("observed handoffs do not form a chain");
			}
			handoffs.push({ fromAuthorityEpoch, effectiveEpoch, previousAuthorityDigest, nextAuthorityDigest });
		}
		if (handoffs.length === 0) fail("observed peer has no handoffs");
		peers.set(objectId, handoffs);
	}
	return peers;
}

/** Restore options of both halves. */
export interface SagaShardRestoreOptions {
	/**
	 * Memory to share with the object's other half. The snapshot's own is merged into it, and the restored shard then
	 * uses this map. It is left as it was when restoring throws.
	 */
	readonly observedPeerHandoffs?: ObservedPeerHandoffs;
}

/** Binds a completely restored shard to a shared memory. */
function bindPeerHandoffs<State extends PeerAuthorityMemory & { readonly objectId: string }>(
	state: State,
	options: SagaShardRestoreOptions | undefined
): State {
	if (options?.observedPeerHandoffs === undefined) return state;
	const observedPeerHandoffs = sharedPeerHandoffs(options.observedPeerHandoffs, state.objectId);
	mergePeerHandoffs(observedPeerHandoffs, state.observedPeerHandoffs);
	return { ...state, observedPeerHandoffs };
}

/** Deterministic snapshot of a source shard; it includes every unreconciled reserve. */
export function serializeSourceSagaShard(state: SourceSagaShardState): Uint8Array {
	return encodeSnapshot({
		kind: SOURCE_SNAPSHOT_KIND,
		version: 1,
		objectId: state.objectId,
		currentEpoch: state.currentEpoch,
		activeAssets: sortedEntries(state.activeAssets),
		reservations: [...sourceReservations(state)]
			.sort((a, b) => compareStrings(a.reservationDigest, b.reservationDigest))
			.map((record) => ({
				reservation: copyReservation(record.reservation),
				reservationDigest: record.reservationDigest,
				reserveEpoch: record.reserveEpoch,
				expiryEpoch: record.expiryEpoch,
				phase: record.phase,
				opRef: record.opRef,
				...(record.sealedAtEpoch !== undefined ? { sealedAtEpoch: record.sealedAtEpoch } : {}),
			})),
		usedNonces: [...state.usedNonces].sort(compareStrings),
		sealedEpochs: epochIntervals(state.sealedEpochs),
		prunedEpochs: epochIntervals(state.prunedEpochs),
		observedPeerHandoffs: encodePeerHandoffs(state),
	});
}

function readSourceRecord(value: unknown, objectId: string, currentEpoch: number): SagaReservationRecord {
	const raw = readRecord(value, "reservation record");
	const reservation = readReservation(raw.reservation);
	if (reservation.srcObjectId !== objectId) fail("reservation belongs to another source");
	if (raw.reservationDigest !== sagaReservationDigest(reservation)) fail("reservation digest mismatch");
	const reserveEpoch = readEpoch(raw.reserveEpoch, "reserveEpoch");
	const expiryEpoch = readEpoch(raw.expiryEpoch, "expiryEpoch");
	if (reserveEpoch > currentEpoch || expiryEpoch !== reserveEpoch + reservation.ttlEpochs) fail("reservation epochs");
	const phase = raw.phase;
	if (phase !== "reserved" && phase !== "finalized" && phase !== "aborted") return fail("unknown phase");
	if (!isValidIdentifier(raw.opRef)) return fail("invalid opRef");
	const sealed = raw.sealedAtEpoch !== undefined;
	if (sealed && (raw.sealedAtEpoch !== reserveEpoch || reserveEpoch >= currentEpoch)) fail("sealedAtEpoch");
	// Reading a sealed reserve back as unsealed would let a bare requester abort release it.
	if (!sealed && (phase === "finalized" || (phase === "reserved" && reserveEpoch !== currentEpoch))) {
		fail("reserve is missing its seal");
	}
	return {
		reservation,
		reservationDigest: sagaReservationDigest(reservation),
		reserveEpoch,
		expiryEpoch,
		phase,
		opRef: raw.opRef,
		...(sealed ? { sealedAtEpoch: reserveEpoch } : {}),
	};
}

/** Restores a source shard, throwing on any snapshot that breaks the shard's own invariants. */
export function deserializeSourceSagaShard(bytes: Uint8Array, options?: SagaShardRestoreOptions): SourceSagaShardState {
	const root = readSnapshot(bytes, SOURCE_SNAPSHOT_KIND);
	const currentEpoch = readEpoch(root.currentEpoch, "currentEpoch");
	const state: SourceSagaShardState = {
		objectId: root.objectId,
		activeAssets: readAssets(root.activeAssets, "activeAssets"),
		escrowedReservations: new Map(),
		terminalReservations: new Map(),
		usedNonces: readUnique(
			readArray(root.usedNonces, "usedNonces").map((nonce) => readString(nonce, "nonce")),
			"usedNonces"
		),
		currentEpoch,
		sealedEpochs: readEpochIntervals(root.sealedEpochs, "sealedEpochs", currentEpoch),
		prunedEpochs: readEpochIntervals(root.prunedEpochs, "prunedEpochs", currentEpoch),
		observedPeerHandoffs: readPeerHandoffs(root.observedPeerHandoffs, root.objectId),
	};
	for (const epoch of state.prunedEpochs) if (!state.sealedEpochs.has(epoch)) fail("pruned epoch was never sealed");
	const nonces = new Set<string>();
	const escrowedAssets = new Set<string>();
	const finalizedAssets = new Set<string>();
	for (const value of readArray(root.reservations, "reservations")) {
		const record = readSourceRecord(value, state.objectId, currentEpoch);
		const { assetId, nonce } = record.reservation;
		if (nonces.has(nonce) || !state.usedNonces.has(nonce)) fail("reservation nonce");
		nonces.add(nonce);
		if (record.sealedAtEpoch !== undefined && !state.sealedEpochs.has(record.reserveEpoch)) {
			fail("sealed reserve lies in an epoch that is not recorded as sealed");
		}
		if (record.phase === "finalized") {
			// Nothing moves an asset back to a source, so a finalized transfer is the last thing that happens to it here.
			if (state.activeAssets.has(assetId) || finalizedAssets.has(assetId)) {
				fail("finalized asset has a second location");
			}
			finalizedAssets.add(assetId);
		}
		if (record.phase !== "reserved") {
			state.terminalReservations.set(record.reservationDigest, record);
			continue;
		}
		if (state.activeAssets.has(assetId) || escrowedAssets.has(assetId)) fail("escrowed asset has a second location");
		if (state.prunedEpochs.has(record.reserveEpoch)) fail("unreconciled reserve lies in a pruned epoch");
		escrowedAssets.add(assetId);
		state.escrowedReservations.set(record.reservationDigest, record);
	}
	// After the loop, because records are ordered by digest and not by age.
	for (const assetId of escrowedAssets) if (finalizedAssets.has(assetId)) fail("finalized asset is still in escrow");
	return bindPeerHandoffs(state, options);
}

/** Deterministic snapshot of a destination shard, including its full redemption ledger and tombstones. */
export function serializeDestinationSagaShard(state: DestinationSagaShardState): Uint8Array {
	return encodeSnapshot({
		kind: DESTINATION_SNAPSHOT_KIND,
		version: 1,
		objectId: state.objectId,
		currentEpoch: state.currentEpoch,
		// Epoch count rather than the -1 sentinel, so every number in the snapshot is non-negative.
		prunedEpochCount: state.prunedUpToEpoch + 1,
		ownedAssets: sortedEntries(state.ownedAssets),
		redeemed: sortedEntries(state.redeemedByKey).map(([, entry]) => ({
			reservation: copyReservation(entry.reservation),
			reservationDigest: entry.reservationDigest,
			redeemedAtEpoch: entry.redeemedAtEpoch,
		})),
		tombstones: sortedEntries(state.nonRedemptionTombstones).map(([key, tombstone]) => {
			const separator = key.indexOf("\0");
			return {
				srcObjectId: key.slice(0, separator),
				nonce: key.slice(separator + 1),
				reservationDigest: tombstone.reservationDigest,
				tombstonedAtEpoch: tombstone.tombstonedAtEpoch,
			};
		}),
		observedPeerHandoffs: encodePeerHandoffs(state),
	});
}

/**
 * Restores a destination shard, throwing on any snapshot in which a transfer is both redeemed and tombstoned, or in
 * which the redemption ledger and the owned assets disagree.
 */
export function deserializeDestinationSagaShard(
	bytes: Uint8Array,
	options?: SagaShardRestoreOptions
): DestinationSagaShardState {
	const root = readSnapshot(bytes, DESTINATION_SNAPSHOT_KIND);
	const currentEpoch = readEpoch(root.currentEpoch, "currentEpoch");
	const prunedEpochCount = readEpoch(root.prunedEpochCount, "prunedEpochCount");
	if (prunedEpochCount > currentEpoch) fail("pruned epoch is not in the past");
	const state: DestinationSagaShardState = {
		objectId: root.objectId,
		ownedAssets: readAssets(root.ownedAssets, "ownedAssets"),
		redeemedByKey: new Map(),
		nonRedemptionTombstones: new Map(),
		currentEpoch,
		prunedUpToEpoch: prunedEpochCount - 1,
		observedPeerHandoffs: readPeerHandoffs(root.observedPeerHandoffs, root.objectId),
	};
	const redeemedAssets = new Set<string>();
	for (const value of readArray(root.redeemed, "redeemed")) {
		const raw = readRecord(value, "redemption entry");
		const reservation = readReservation(raw.reservation);
		const reservationDigest = sagaReservationDigest(reservation);
		const redeemedAtEpoch = readEpoch(raw.redeemedAtEpoch, "redeemedAtEpoch");
		const key = sagaTransferKey(reservation.srcObjectId, reservation.nonce);
		if (reservation.dstObjectId !== state.objectId || raw.reservationDigest !== reservationDigest) {
			fail("redemption entry does not match its reservation");
		}
		if (redeemedAtEpoch > currentEpoch || state.redeemedByKey.has(key)) fail("redemption entry");
		if (redeemedAssets.has(reservation.assetId)) fail("asset was redeemed by two transfers");
		redeemedAssets.add(reservation.assetId);
		if (state.ownedAssets.get(reservation.assetId) !== reservation.recipient) {
			fail("redeemed asset is not owned by its recipient");
		}
		state.redeemedByKey.set(key, { reservation, redeemedAtEpoch, reservationDigest });
	}
	for (const value of readArray(root.tombstones, "tombstones")) {
		const raw = readRecord(value, "tombstone");
		const { srcObjectId, nonce, reservationDigest } = raw;
		const tombstonedAtEpoch = readEpoch(raw.tombstonedAtEpoch, "tombstonedAtEpoch");
		if (!isValidObjectId(srcObjectId) || !isValidIdentifier(nonce) || !isDigestHex(reservationDigest)) {
			return fail("tombstone identity");
		}
		const key = sagaTransferKey(srcObjectId, nonce);
		if (tombstonedAtEpoch > currentEpoch || state.nonRedemptionTombstones.has(key)) fail("tombstone");
		if (state.redeemedByKey.has(key)) fail("transfer is both redeemed and tombstoned");
		state.nonRedemptionTombstones.set(key, { reservationDigest, tombstonedAtEpoch });
	}
	return bindPeerHandoffs(state, options);
}

// --- Conservation oracle --------------------------------------------------------------------------------------

/** A committed saga effect. Rejected, duplicate and crash-lost operations have no effect and are not logged. */
export interface SagaHistoryEvent {
	readonly kind: "reserved" | "redeemed" | "tombstoned" | "finalized" | "aborted";
	readonly assetId: string;
	readonly srcObjectId: string;
	readonly nonce: string;
}

export type ConservationInvariant = "I1" | "I2" | "I3" | "I4";

export interface ConservationViolation {
	readonly invariant: ConservationInvariant;
	readonly detail: string;
}

export type ConservationCheckResult =
	| Readonly<{ readonly ok: true }>
	| Readonly<{
			readonly ok: false;
			/** The first violated invariant in I1..I4 order; `violations` lists all of them. */
			readonly invariant: ConservationInvariant;
			readonly detail: string;
			readonly violations: readonly ConservationViolation[];
	  }>;

/**
 * Checks I1-I4 for one asset that started out spendable on the source.
 *
 * - I1 reads the shard states: the asset has exactly one location. Escrow next to a destination copy is one
 *   location (the destination) only if the destination redeemed that very escrow.
 * - I2 and I4 read the effects: a transfer is redeemed at most once, and never both redeemed and refused. They also
 *   require the destination to still hold the ledger entry behind every such effect. An owned asset alone does not
 *   show that it does: a lost entry would let the same certificate, or its refusal, be decided a second time.
 * - I3 counts instances from the effects and requires the shard states to agree, so an instance that a crash or a
 *   compaction silently created or lost is caught even if each shard looks consistent on its own.
 */
export function checkConservationInvariants(input: {
	readonly assetId: string;
	readonly sourceState: SourceSagaShardState;
	readonly destinationState: DestinationSagaShardState;
	readonly historyLog: readonly SagaHistoryEvent[];
}): ConservationCheckResult {
	const { assetId, sourceState, destinationState } = input;
	const violations: ConservationViolation[] = [];
	const violate = (invariant: ConservationInvariant, detail: string): void => {
		violations.push({ invariant, detail: `${assetId}: ${detail}` });
	};

	const active = sourceState.activeAssets.has(assetId);
	const owned = destinationState.ownedAssets.has(assetId);
	const escrows = [...sourceState.escrowedReservations.values()].filter((r) => r.reservation.assetId === assetId);
	const escrow = escrows[0];
	if (active && owned) violate("I1", "spendable on source and destination");
	if (active && escrow !== undefined) violate("I1", "spendable on source while escrowed");
	if (escrows.length > 1) violate("I1", "escrowed more than once");
	if (!active && !owned && escrow === undefined) violate("I1", "has no location");
	if (
		owned &&
		escrow !== undefined &&
		destinationState.redeemedByKey.get(sagaTransferKey(escrow.reservation.srcObjectId, escrow.reservation.nonce))
			?.reservationDigest !== escrow.reservationDigest
	) {
		violate("I1", "spendable on destination while an unrelated escrow is open");
	}

	const transfers = new Map<string, Record<SagaHistoryEvent["kind"], number>>();
	for (const event of input.historyLog) {
		if (event.assetId !== assetId) continue;
		const key = sagaTransferKey(event.srcObjectId, event.nonce);
		let counts = transfers.get(key);
		if (counts === undefined) {
			counts = { reserved: 0, redeemed: 0, tombstoned: 0, finalized: 0, aborted: 0 };
			transfers.set(key, counts);
		}
		counts[event.kind] += 1;
	}
	let onSource = 1;
	let onDestination = 0;
	let inTransit = 0;
	for (const [key, counts] of transfers) {
		const label = key.replace("\0", "/");
		if (counts.redeemed > 1) violate("I2", `${label} was redeemed ${counts.redeemed} times`);
		if (counts.redeemed > 0 && counts.aborted > 0) violate("I4", `${label} was both redeemed and aborted`);
		if (counts.redeemed > 0 && counts.tombstoned > 0) violate("I4", `${label} was both redeemed and tombstoned`);
		const entry = destinationState.redeemedByKey.get(key);
		if (counts.redeemed > 0 && entry?.reservation.assetId !== assetId) {
			violate("I2", `${label} was redeemed but its ledger entry is lost`);
		}
		if (counts.tombstoned > 0 && !destinationState.nonRedemptionTombstones.has(key)) {
			violate("I4", `${label} was refused but its tombstone is lost`);
		}
		onSource += counts.aborted - counts.reserved;
		onDestination += counts.redeemed;
		if (counts.redeemed === 0) inTransit += counts.reserved - counts.aborted - counts.finalized;
	}
	for (const key of destinationState.redeemedByKey.keys()) {
		if (destinationState.nonRedemptionTombstones.has(key)) violate("I4", "ledger holds both outcomes for a transfer");
	}
	if (onSource + onDestination > 1) violate("I3", `${onSource + onDestination} spendable instances`);
	if (onSource + onDestination + inTransit < 1) violate("I3", "no conserved instance");
	if (onSource !== (active ? 1 : 0) || onDestination !== (owned ? 1 : 0) || inTransit !== (escrow && !owned ? 1 : 0)) {
		violate("I3", "shard states disagree with the committed effects");
	}

	const [first] = violations.sort((a, b) => compareStrings(a.invariant, b.invariant));
	return first === undefined ? { ok: true } : { ok: false, ...first, violations };
}
