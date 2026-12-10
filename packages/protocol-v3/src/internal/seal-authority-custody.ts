import {
	captureSigningRequestScope,
	type CapturedSigningRequest,
	type SigningRequestScope,
	type SigningNativeAdmissionFactory,
} from "./seal-signing-request.js";

export interface CertifiedSealAuthorityMaterial {
	readonly currentAnchorDigest: string;
	readonly currentEpoch: number;
	readonly exactCanonicalCurrentAnchorPreimageBytes: Uint8Array;
	readonly exactCanonicalProfileBytes: Uint8Array;
	readonly exactCanonicalSignerSetBytes: Uint8Array;
	readonly genesisAnchorDigest: string;
	readonly objectId: string;
	readonly profileId: "attested-bft-v1" | "delegated-trusted-v1";
	readonly quorum: number;
	readonly signerCount: number;
}

export interface CreatorAnchorTrustMaterial {
	readonly currentAnchorDigest: string;
	readonly currentEpoch: number;
	readonly detachedCurrentAnchorSignature: Uint8Array;
	readonly exactCanonicalCurrentAnchorPreimageBytes: Uint8Array;
	readonly exactCanonicalProfileBytes: Uint8Array;
	readonly exactCanonicalSignerSetBytes: Uint8Array;
	readonly genesisAnchorDigest: string;
	readonly objectId: string;
	readonly publicKey: Uint8Array;
	readonly quorum: 1;
}

export interface CreatorAnchorSigningRequest {
	readonly __creatorAnchorSigningRequest?: never;
}

export const certifiedSealAuthorityResolver: unique symbol = Symbol("certifiedSealAuthorityResolver");
export const certifiedAnchorTrustSuccessorMinter: unique symbol = Symbol("certifiedAnchorTrustSuccessorMinter");
export const creatorAnchorTrustCheckpointPredecessorMinter: unique symbol = Symbol(
	"creatorAnchorTrustCheckpointPredecessorMinter"
);
export const creatorAnchorTrustResolver: unique symbol = Symbol("creatorAnchorTrustResolver");
export const creatorAnchorTrustSourceContextMinter: unique symbol = Symbol("creatorAnchorTrustSourceContextMinter");
export const creatorAnchorTrustSuccessorMinter: unique symbol = Symbol("creatorAnchorTrustSuccessorMinter");

export interface CertifiedSignerRotationMaterial {
	readonly exactCanonicalNextProfileBytes: Uint8Array;
	readonly exactCanonicalNextSignerSetBytes: Uint8Array;
	readonly nextQuorum: number;
	readonly nextSignerCount: number;
}

type SealAuthorityResolver = (trust: CertifiedAnchorTrust) => CertifiedSealAuthorityMaterial | undefined;
type CertifiedAnchorTrustSuccessorMinter = (
	currentTrust: CertifiedAnchorTrust,
	exactCanonicalSuccessorAnchorPreimageBytes: Uint8Array,
	rotation?: CertifiedSignerRotationMaterial
) => CertifiedAnchorTrust | undefined;

let singletonResolver: SealAuthorityResolver | undefined;
let certifiedSuccessorMinter: CertifiedAnchorTrustSuccessorMinter | undefined;

type CreatorAnchorTrustResolver = (trust: CurrentAnchorTrust) => CreatorAnchorTrustMaterial | undefined;
type CreatorAnchorTrustSuccessorMinter = (
	currentTrust: CurrentAnchorTrust,
	exactCanonicalSuccessorAnchorPreimageBytes: Uint8Array,
	detachedSuccessorAnchorSignature: Uint8Array
) => CurrentAnchorTrust | undefined;
type CreatorAnchorTrustCheckpointPredecessorMinter = CreatorAnchorTrustSuccessorMinter;

let creatorResolver: CreatorAnchorTrustResolver | undefined;
let creatorCheckpointPredecessorMinter: CreatorAnchorTrustCheckpointPredecessorMinter | undefined;
let creatorSuccessorMinter: CreatorAnchorTrustSuccessorMinter | undefined;
let creatorSourceContextMinter: CreatorAnchorTrustSuccessorMinter | undefined;
const creatorAnchorRequestDigests = new WeakMap<CreatorAnchorSigningRequest, CapturedSigningRequest>();

/**
 * Installs the one resolver owned by the public anchor-trust singleton.
 * @param resolver - Resolver bound to the singleton's private WeakMap.
 */
export function installCertifiedSealAuthorityResolver(resolver: SealAuthorityResolver): void {
	if (singletonResolver !== undefined) throw new Error("certified seal authority resolver already installed");
	singletonResolver = resolver;
}

/**
 * Resolves seal material only through the installed singleton custody.
 * @param trust - Candidate certified trust capability.
 * @returns Detached epoch-zero material or undefined for foreign custody.
 */
export function resolveCertifiedSealAuthorityMaterial(
	trust: CertifiedAnchorTrust
): CertifiedSealAuthorityMaterial | undefined {
	return singletonResolver?.(trust);
}

/**
 * Installs the certified multi-signer successor minter owned by the anchor-trust singleton.
 * @param minter - Successor minter bound to the singleton's private certified WeakMap.
 */
export function installCertifiedAnchorTrustSuccessorMinter(minter: CertifiedAnchorTrustSuccessorMinter): void {
	if (certifiedSuccessorMinter !== undefined)
		throw new Error("certified anchor trust successor minter already installed");
	certifiedSuccessorMinter = minter;
}

/**
 * Mints a CommitQC-authenticated certified successor into the singleton's private certified registry.
 * Only called by certified-close after full q-of-N CommitQC and CutValue verification.
 * @param currentTrust - Genuine current certified trust capability.
 * @param exactCanonicalSuccessorAnchorPreimageBytes - Deterministic successor epoch-anchor preimage.
 * @returns Successor certified trust capability at currentEpoch + 1, or undefined on mismatch.
 */
export function mintCertifiedAnchorTrustSuccessor(
	currentTrust: CertifiedAnchorTrust,
	exactCanonicalSuccessorAnchorPreimageBytes: Uint8Array,
	rotation?: CertifiedSignerRotationMaterial
): CertifiedAnchorTrust | undefined {
	return certifiedSuccessorMinter?.(currentTrust, exactCanonicalSuccessorAnchorPreimageBytes, rotation);
}

/**
 * Installs creator-trust resolution and successor minting from the singleton registry.
 * @param resolver - Resolver bound to the singleton creator-trust WeakMap.
 * @param checkpointPredecessorMinter - Bounded checkpoint predecessor mint bound to the same WeakMap.
 * @param successorMinter - Successor mint bound to the same private WeakMap.
 */
export function installCreatorAnchorTrustCustody(
	resolver: CreatorAnchorTrustResolver,
	checkpointPredecessorMinter: CreatorAnchorTrustCheckpointPredecessorMinter,
	successorMinter: CreatorAnchorTrustSuccessorMinter,
	sourceContextMinter: CreatorAnchorTrustSuccessorMinter
): void {
	if (
		creatorResolver !== undefined ||
		creatorCheckpointPredecessorMinter !== undefined ||
		creatorSuccessorMinter !== undefined ||
		creatorSourceContextMinter !== undefined
	) {
		throw new Error("creator anchor trust custody already installed");
	}
	creatorResolver = resolver;
	creatorCheckpointPredecessorMinter = checkpointPredecessorMinter;
	creatorSuccessorMinter = successorMinter;
	creatorSourceContextMinter = sourceContextMinter;
}

/** Authenticates a historical signed context using the genuine unchanged fixed creator. */
export function mintCreatorAnchorTrustSourceContext(
	currentTrust: CurrentAnchorTrust,
	exactCanonicalAnchorPreimageBytes: Uint8Array,
	detachedAnchorSignature: Uint8Array
): CurrentAnchorTrust | undefined {
	return creatorSourceContextMinter?.(currentTrust, exactCanonicalAnchorPreimageBytes, detachedAnchorSignature);
}

/**
 * Resolves genuine creator trust through the singleton's private WeakMap.
 * @param trust - Candidate current creator trust.
 * @returns Detached immutable material, or undefined for foreign custody.
 */
export function resolveCreatorAnchorTrustMaterial(trust: CurrentAnchorTrust): CreatorAnchorTrustMaterial | undefined {
	return creatorResolver?.(trust);
}

/**
 * Mints a verified successor into the singleton's private creator-trust registry.
 * @param currentTrust - Genuine current creator-trust capability.
 * @param exactCanonicalSuccessorAnchorPreimageBytes - Exact verified successor-anchor preimage.
 * @param detachedSuccessorAnchorSignature - Exact creator signature over the successor digest.
 * @returns A new singleton creator-trust capability, or undefined for invalid custody.
 */
export function mintCreatorAnchorTrustSuccessor(
	currentTrust: CurrentAnchorTrust,
	exactCanonicalSuccessorAnchorPreimageBytes: Uint8Array,
	detachedSuccessorAnchorSignature: Uint8Array
): CurrentAnchorTrust | undefined {
	return creatorSuccessorMinter?.(
		currentTrust,
		exactCanonicalSuccessorAnchorPreimageBytes,
		detachedSuccessorAnchorSignature
	);
}

/**
 * Mints an already-authenticated checkpoint predecessor through singleton custody.
 * @param genesisTrust - Genuine creator genesis capability whose fixed carriers are inherited.
 * @param exactCanonicalPredecessorAnchorPreimageBytes - Exact verified predecessor-anchor preimage.
 * @param detachedPredecessorAnchorSignature - Exact creator signature over the predecessor digest.
 * @returns A checkpoint-local predecessor capability, or undefined for invalid/uninstalled custody.
 */
export function mintCreatorAnchorTrustCheckpointPredecessor(
	genesisTrust: CurrentAnchorTrust,
	exactCanonicalPredecessorAnchorPreimageBytes: Uint8Array,
	detachedPredecessorAnchorSignature: Uint8Array
): CurrentAnchorTrust | undefined {
	return creatorCheckpointPredecessorMinter?.(
		genesisTrust,
		exactCanonicalPredecessorAnchorPreimageBytes,
		detachedPredecessorAnchorSignature
	);
}

/**
 * Mints one creator-anchor request only after creator-close validates the full tuple.
 * @param digest - Exact registered epoch-anchor digest.
 * @returns Fieldless destructive-use signing request.
 */
export function mintCreatorAnchorSigningRequest(digest: Uint8Array): CreatorAnchorSigningRequest {
	const request = Object.freeze({}) as CreatorAnchorSigningRequest;
	creatorAnchorRequestDigests.set(request, { digest: Uint8Array.from(digest), scope: undefined, admission: undefined });
	return request;
}

/** Closing scope is attached only by the original verified successor/QC owner. */
export function scopeCreatorAnchorSigningRequest(
	request: CreatorAnchorSigningRequest,
	scope: SigningRequestScope
): void {
	const captured = creatorAnchorRequestDigests.get(request);
	if (captured === undefined || captured.scope !== undefined) throw new TypeError("UNTRUSTED_ANCHOR_SCOPE");
	creatorAnchorRequestDigests.set(request, { ...captured, scope: captureSigningRequestScope(scope) });
}

/** Trusted original actor binds its genuine native signing custody once. */
export function bindCreatorAnchorSigningRequest(
	request: CreatorAnchorSigningRequest,
	admission: SigningNativeAdmissionFactory
): void {
	const captured = creatorAnchorRequestDigests.get(request);
	if (captured?.scope === undefined || captured.admission !== undefined || typeof admission !== "function")
		throw new TypeError("UNTRUSTED_SIGNING_ADMISSION_BINDING");
	creatorAnchorRequestDigests.set(request, { ...captured, admission });
}

/**
 * Destructively resolves one protocol-authored creator-anchor request.
 * @param request - Candidate fieldless signing request.
 * @returns Detached anchor digest, or undefined for foreign/already-consumed input.
 */
export function consumeCreatorAnchorSigningRequestDigest(request: unknown): CapturedSigningRequest | undefined {
	if (request === null || typeof request !== "object") return undefined;
	const captured = creatorAnchorRequestDigests.get(request as CreatorAnchorSigningRequest);
	if (captured === undefined) return undefined;
	creatorAnchorRequestDigests.delete(request as CreatorAnchorSigningRequest);
	return Object.freeze({
		...captured,
		digest: Uint8Array.from(captured.digest),
		scope: captured.scope === undefined ? undefined : captureSigningRequestScope(captured.scope),
	});
}
import type { CertifiedAnchorTrust, CurrentAnchorTrust } from "../index.js";
