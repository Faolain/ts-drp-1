import { compareBytes, encodeCanonical, hashDomain } from "@ts-drp/canonical";

import type { CertifiedAnchorTrust } from "./index.js";
import { decodeCanonicalWithExactness } from "./internal/canonical-exactness.js";
import {
	mintCertifiedAnchorTrustSuccessor,
	resolveCertifiedSealAuthorityMaterial,
} from "./internal/seal-authority-custody.js";
import {
	openSealAuthority,
	SEAL_CANONICAL_RECORD_MAX_BYTES,
	type SealAuthority,
	verifyProposalBundle,
	verifySealQC,
	verifySealVoteCarrier,
} from "./seal.js";
import registryJson from "../registry/registry-v1.json" with { type: "json" };

const registry = registryJson as unknown as {
	readonly kinds: Readonly<
		Record<
			string,
			Readonly<{
				readonly domain: string;
				readonly fields: readonly {
					name: string;
					required: boolean;
					type: string;
					const: unknown;
					constraints: Readonly<Record<string, unknown>>;
				}[];
			}>
		>
	>;
};

const digestHex = /^[0-9a-f]{64}$/u;
const publicKeyHex = /^[0-9a-f]{64}$/u;
const textEncoder = new TextEncoder();
const MAXIMUM_CERTIFIED_SIGNERS = 8;
const MAXIMUM_CERTIFIED_SIGNER_ID_BYTES = 64;
const ACTIVE_CERTIFIED_PROFILE_SUITE = "ed25519-seal-v3";

export interface CertifiedSignerInfo {
	readonly publicKey: string;
	readonly publicKeyBytes: Uint8Array;
	readonly signerId: string;
}

export interface CertifiedVoteCarrier {
	readonly exactCanonicalPreimageBytes: Uint8Array;
	readonly signature: Uint8Array;
}

export interface CertifiedRoundChangeCarrier {
	readonly exactCanonicalRoundChangeBytes: Uint8Array;
	readonly signature: Uint8Array;
}

export interface CertifiedProposalBundle {
	readonly exactCanonicalCutValueBytes: Uint8Array;
	readonly exactCanonicalLeaderVotePreimageBytes: Uint8Array;
	readonly exactCanonicalProposalBytes: Uint8Array;
	readonly leaderVoteSignature: Uint8Array;
	readonly newRoundCertificate?: readonly CertifiedRoundChangeCarrier[];
}

export interface PrepareCertifiedCloseInput {
	readonly aclDigest: string;
	readonly archiveIndexRoot: string;
	readonly blueprintDigest: string;
	readonly closeReason: string;
	readonly closeSetCount: number;
	readonly closeSetRoot: string;
	readonly currentTrust: CertifiedAnchorTrust;
	readonly exactCanonicalAvailabilityPolicyBytes: Uint8Array;
	readonly exactCanonicalNextSignerSetBytes: Uint8Array;
	readonly exactCanonicalParametersBytes: Uint8Array;
	readonly historyRoot: string;
	readonly historySize: number;
	readonly nextQuorum?: number;
	readonly snapshotManifestDigest: string;
	readonly stateDigest: string;
}

export interface ValidatedCertifiedSignerRotation {
	readonly exactCanonicalNextProfileBytes: Uint8Array;
	readonly exactCanonicalNextSignerSetBytes: Uint8Array;
	readonly nextProfileDigest: string;
	readonly nextQuorum: number;
	readonly nextSignerCount: number;
	readonly nextSignerSetDigest: string;
	readonly ok: true;
	readonly signers: readonly CertifiedSignerInfo[];
}

function failure<Reason extends string>(reason: Reason): Readonly<{ ok: false; reason: Reason }> {
	return Object.freeze({ ok: false as const, reason });
}

function hex(bytes: Uint8Array): string {
	let output = "";
	for (const byte of bytes) output += byte.toString(16).padStart(2, "0");
	return output;
}

function hexBytes(value: string): Uint8Array {
	const output = new Uint8Array(value.length / 2);
	for (let index = 0; index < output.length; index++) {
		output[index] = Number.parseInt(value.slice(index * 2, index * 2 + 2), 16);
	}
	return output;
}

function plainRecord(value: unknown): value is Readonly<Record<string, unknown>> {
	if (value === null || typeof value !== "object" || Array.isArray(value)) return false;
	const prototype = Object.getPrototypeOf(value) as object | null;
	return prototype === Object.prototype || prototype === null;
}

function safeInteger(value: unknown, minimum = 0, maximum = Number.MAX_SAFE_INTEGER): value is number {
	return typeof value === "number" && Number.isSafeInteger(value) && value >= minimum && value <= maximum;
}

function compareUtf8(left: string, right: string): number {
	return compareBytes(textEncoder.encode(left), textEncoder.encode(right));
}

function copyExactBytes(
	value: unknown,
	expectedLength?: number,
	maximumLength = SEAL_CANONICAL_RECORD_MAX_BYTES
): Uint8Array | undefined {
	if (
		!(value instanceof Uint8Array) ||
		Object.getPrototypeOf(value) !== Uint8Array.prototype ||
		value.byteOffset !== 0 ||
		value.byteLength !== value.buffer.byteLength ||
		value.byteLength > maximumLength ||
		(expectedLength !== undefined && value.byteLength !== expectedLength)
	) {
		return undefined;
	}
	return Uint8Array.from(value);
}

function decodeExact(bytes: Uint8Array): unknown {
	try {
		const decoded = decodeCanonicalWithExactness(bytes);
		return decoded.exact ? decoded.value : undefined;
	} catch {
		return undefined;
	}
}

function isValidSignerId(value: unknown): value is string {
	if (typeof value !== "string" || value.length === 0) return false;
	if (textEncoder.encode(value).byteLength > MAXIMUM_CERTIFIED_SIGNER_ID_BYTES) return false;
	for (let index = 0; index < value.length; index++) {
		const code = value.charCodeAt(index);
		if (code <= 0x1f || (code >= 0x7f && code <= 0x9f)) return false;
		if (code >= 0xd800 && code <= 0xdbff) {
			const trailing = value.charCodeAt(++index);
			if (trailing < 0xdc00 || trailing > 0xdfff) return false;
		} else if (code >= 0xdc00 && code <= 0xdfff) {
			return false;
		}
	}
	return true;
}

function buildSuccessorAnchorBytes(
	currentAnchor: Readonly<Record<string, unknown>>,
	cut: Readonly<Record<string, unknown>>,
	cutDigest: string,
	nextSignerSetDigest: string,
	nextProfileDigest: string
): Uint8Array {
	return encodeCanonical({
		aclDigest: cut.aclDigest,
		archiveIndexRoot: cut.archiveIndexRoot,
		blueprintDigest: cut.blueprintDigest,
		cryptoSuiteId: currentAnchor.cryptoSuiteId,
		cutDigest,
		epoch: (cut.epoch as number) + 1,
		historyRoot: cut.historyRoot,
		historySize: cut.historySize,
		kind: "drp-epoch-anchor",
		objectId: cut.objectId,
		parametersDigest: currentAnchor.parametersDigest,
		previousAnchor: cut.previousAnchor,
		profileDigest: nextProfileDigest,
		protocolMajor: 3,
		signerSetDigest: nextSignerSetDigest,
		stateDigest: cut.stateDigest,
	});
}

function decodeSignerRoster(exactCanonicalSignerSetBytes: Uint8Array): readonly CertifiedSignerInfo[] | undefined {
	const decoded = decodeExact(exactCanonicalSignerSetBytes);
	if (!Array.isArray(decoded) || decoded.length === 0 || decoded.length > MAXIMUM_CERTIFIED_SIGNERS) return undefined;
	const roster: CertifiedSignerInfo[] = [];
	const seenIds = new Set<string>();
	const seenKeys = new Set<string>();
	let prevId: string | undefined;
	for (const entry of decoded) {
		if (!plainRecord(entry)) return undefined;
		const keys = Reflect.ownKeys(entry);
		if (
			keys.length !== 2 ||
			!Object.hasOwn(entry, "publicKey") ||
			!Object.hasOwn(entry, "signerId") ||
			!isValidSignerId(entry.signerId) ||
			typeof entry.publicKey !== "string" ||
			!publicKeyHex.test(entry.publicKey) ||
			seenIds.has(entry.signerId) ||
			seenKeys.has(entry.publicKey)
		) {
			return undefined;
		}
		if (prevId !== undefined && compareUtf8(prevId, entry.signerId) >= 0) return undefined;
		seenIds.add(entry.signerId);
		seenKeys.add(entry.publicKey);
		prevId = entry.signerId;
		roster.push(
			Object.freeze({
				publicKey: entry.publicKey,
				publicKeyBytes: hexBytes(entry.publicKey),
				signerId: entry.signerId,
			})
		);
	}
	return Object.freeze(roster);
}

/**
 * Validates a candidate epoch-boundary nextSignerSet & quorum threshold against the active trust profile.
 * - delegated-trusted-v1: 1 <= nextQuorum <= N (1 <= N <= 8)
 * - attested-bft-v1: floor(2N/3) + 1 <= nextQuorum <= N (1 <= N <= 8, supporting N=1,q=1 -> N=4,q=3 upgrade)
 */
export function validateCertifiedSignerRotation(
	input: Readonly<{
		readonly exactCanonicalNextSignerSetBytes: Uint8Array;
		readonly fallbackQuorum: number;
		readonly nextQuorum?: number;
		readonly profileId: "attested-bft-v1" | "delegated-trusted-v1";
	}>
): Readonly<
	{ ok: false; reason: "INVALID_NEXT_QUORUM" | "INVALID_NEXT_SIGNER_SET" } | ValidatedCertifiedSignerRotation
> {
	try {
		if (
			!plainRecord(input) ||
			(input.profileId !== "delegated-trusted-v1" && input.profileId !== "attested-bft-v1") ||
			!safeInteger(input.fallbackQuorum, 1, MAXIMUM_CERTIFIED_SIGNERS)
		) {
			return failure("INVALID_NEXT_SIGNER_SET");
		}
		const nextSignerSetBytes = copyExactBytes(input.exactCanonicalNextSignerSetBytes);
		if (nextSignerSetBytes === undefined || nextSignerSetBytes.byteLength === 0) {
			return failure("INVALID_NEXT_SIGNER_SET");
		}
		const signers = decodeSignerRoster(nextSignerSetBytes);
		if (signers === undefined) return failure("INVALID_NEXT_SIGNER_SET");
		const nextSignerCount = signers.length;
		if (input.nextQuorum !== undefined && !safeInteger(input.nextQuorum, 1, MAXIMUM_CERTIFIED_SIGNERS)) {
			return failure("INVALID_NEXT_QUORUM");
		}
		const resolvedQuorum = input.nextQuorum ?? input.fallbackQuorum;
		const validQuorum =
			input.profileId === "delegated-trusted-v1"
				? resolvedQuorum >= 1 && resolvedQuorum <= nextSignerCount
				: resolvedQuorum >= Math.floor((2 * nextSignerCount) / 3) + 1 && resolvedQuorum <= nextSignerCount;
		if (!validQuorum) return failure("INVALID_NEXT_QUORUM");

		const canonicalSigners = signers.map((entry) => ({
			publicKey: entry.publicKey,
			signerId: entry.signerId,
		}));
		const exactCanonicalNextProfileBytes = encodeCanonical({
			cryptoSuiteId: ACTIVE_CERTIFIED_PROFILE_SUITE,
			profileId: input.profileId,
			quorum: resolvedQuorum,
			signers: canonicalSigners,
		});
		const nextSignerSetDigest = hex(hashDomain("ts-drp/signer-set/v3", nextSignerSetBytes));
		const nextProfileDigest = hex(hashDomain("ts-drp/profile/v3", exactCanonicalNextProfileBytes));
		return Object.freeze({
			exactCanonicalNextProfileBytes: Uint8Array.from(exactCanonicalNextProfileBytes),
			exactCanonicalNextSignerSetBytes: Uint8Array.from(nextSignerSetBytes),
			nextProfileDigest,
			nextQuorum: resolvedQuorum,
			nextSignerCount,
			nextSignerSetDigest,
			ok: true as const,
			signers,
		});
	} catch {
		return failure("INVALID_NEXT_SIGNER_SET");
	}
}

/**
 * Resolves the authenticated signer roster and current anchor metadata from a genuine CertifiedAnchorTrust.
 */
export function resolveCertifiedSigners(trust: CertifiedAnchorTrust): Readonly<
	| { ok: false; reason: string }
	| {
			readonly currentAnchor: Readonly<Record<string, unknown>>;
			readonly currentAnchorDigest: string;
			readonly currentEpoch: number;
			readonly exactCanonicalCurrentAnchorPreimageBytes: Uint8Array;
			readonly exactCanonicalProfileBytes: Uint8Array;
			readonly exactCanonicalSignerSetBytes: Uint8Array;
			readonly genesisAnchorDigest: string;
			readonly objectId: string;
			readonly ok: true;
			readonly profileId: "attested-bft-v1" | "delegated-trusted-v1";
			readonly quorum: number;
			readonly signerCount: number;
			readonly signers: readonly CertifiedSignerInfo[];
	  }
> {
	const material = resolveCertifiedSealAuthorityMaterial(trust);
	if (material === undefined) return failure("UNTRUSTED_CURRENT_ANCHOR");
	const currentAnchor = decodeExact(material.exactCanonicalCurrentAnchorPreimageBytes);
	const signers = decodeSignerRoster(material.exactCanonicalSignerSetBytes);
	if (!plainRecord(currentAnchor) || signers === undefined) return failure("CERTIFIED_MATERIAL_INVALID");
	return Object.freeze({
		currentAnchor,
		currentAnchorDigest: material.currentAnchorDigest,
		currentEpoch: material.currentEpoch,
		exactCanonicalCurrentAnchorPreimageBytes: Uint8Array.from(material.exactCanonicalCurrentAnchorPreimageBytes),
		exactCanonicalProfileBytes: Uint8Array.from(material.exactCanonicalProfileBytes),
		exactCanonicalSignerSetBytes: Uint8Array.from(material.exactCanonicalSignerSetBytes),
		genesisAnchorDigest: material.genesisAnchorDigest,
		objectId: material.objectId,
		ok: true as const,
		profileId: material.profileId,
		quorum: material.quorum,
		signerCount: material.signerCount,
		signers,
	});
}

/**
 * Prepares an exact registered CutValue and deterministic successor EpochAnchor for a certified multi-signer room.
 */
export function prepareCertifiedClose(input: PrepareCertifiedCloseInput): Readonly<
	| { ok: false; reason: string }
	| {
			readonly exactCanonicalCutValueBytes: Uint8Array;
			readonly exactCanonicalSuccessorAnchorPreimageBytes: Uint8Array;
			readonly ok: true;
			readonly successorAnchorDigest: string;
			readonly successorEpoch: number;
			readonly valueDigest: string;
	  }
> {
	try {
		if (!plainRecord(input)) return failure("CUT_VALUE_MISMATCH");
		const material = resolveCertifiedSealAuthorityMaterial(input.currentTrust);
		if (material === undefined) return failure("UNTRUSTED_CURRENT_ANCHOR");
		const currentAnchor = decodeExact(material.exactCanonicalCurrentAnchorPreimageBytes);
		const availabilityBytes = copyExactBytes(input.exactCanonicalAvailabilityPolicyBytes);
		const nextSignerSetBytes = copyExactBytes(input.exactCanonicalNextSignerSetBytes);
		const parametersBytes = copyExactBytes(input.exactCanonicalParametersBytes);
		if (
			!plainRecord(currentAnchor) ||
			availabilityBytes === undefined ||
			nextSignerSetBytes === undefined ||
			parametersBytes === undefined
		) {
			return failure("CUT_VALUE_MISMATCH");
		}
		const validatedRotation = validateCertifiedSignerRotation({
			exactCanonicalNextSignerSetBytes: nextSignerSetBytes,
			fallbackQuorum: material.quorum,
			...(input.nextQuorum === undefined ? {} : { nextQuorum: input.nextQuorum }),
			profileId: material.profileId,
		});
		if (!validatedRotation.ok) {
			return failure(validatedRotation.reason);
		}
		const parameters = decodeExact(parametersBytes);
		const nextSignerSet = decodeExact(nextSignerSetBytes);
		if (
			!plainRecord(parameters) ||
			!Array.isArray(nextSignerSet) ||
			hex(hashDomain("ts-drp/parameters/v3", parametersBytes)) !== currentAnchor.parametersDigest
		) {
			return failure("CUT_VALUE_MISMATCH");
		}
		for (const field of [
			input.aclDigest,
			input.archiveIndexRoot,
			input.blueprintDigest,
			input.closeSetRoot,
			input.historyRoot,
			input.snapshotManifestDigest,
			input.stateDigest,
		]) {
			if (typeof field !== "string" || !digestHex.test(field)) return failure("CUT_VALUE_MISMATCH");
		}
		if (
			input.blueprintDigest !== currentAnchor.blueprintDigest ||
			typeof input.closeReason !== "string" ||
			input.closeReason.length < 1 ||
			input.closeReason.length > 128 ||
			!safeInteger(input.closeSetCount, 0) ||
			!safeInteger(input.historySize, 0) ||
			!safeInteger(currentAnchor.historySize, 0) ||
			input.historySize !== currentAnchor.historySize + input.closeSetCount
		) {
			return failure("CUT_VALUE_MISMATCH");
		}
		const availabilityPolicyDigest = hex(hashDomain("ts-drp/availability-policy/v3", availabilityBytes));
		const rotated =
			compareBytes(nextSignerSetBytes, material.exactCanonicalSignerSetBytes) !== 0 ||
			validatedRotation.nextQuorum !== material.quorum;
		const cut = {
			aclDigest: input.aclDigest,
			archiveIndexRoot: input.archiveIndexRoot,
			availabilityPolicyDigest,
			blueprintDigest: input.blueprintDigest,
			closeReason: input.closeReason,
			closeSetCount: input.closeSetCount,
			closeSetRoot: input.closeSetRoot,
			encodingVersion: "drp-canonical-profile-1",
			epoch: material.currentEpoch,
			historyRoot: input.historyRoot,
			historySize: input.historySize,
			kind: "drp-hard-epoch-cut",
			...(rotated ? { nextQuorum: validatedRotation.nextQuorum } : {}),
			nextSignerSet,
			objectId: material.objectId,
			parameters,
			previousAnchor: material.currentAnchorDigest,
			previousCutDigest: currentAnchor.cutDigest,
			previousHistoryRoot: currentAnchor.historyRoot,
			previousHistorySize: currentAnchor.historySize,
			protocolMajor: 3,
			snapshotManifestDigest: input.snapshotManifestDigest,
			stateDigest: input.stateDigest,
		};
		const exactCanonicalCutValueBytes = encodeCanonical(cut);
		if (exactCanonicalCutValueBytes.byteLength > SEAL_CANONICAL_RECORD_MAX_BYTES) {
			return failure("CUT_VALUE_TOO_LARGE");
		}
		const valueDigest = hex(hashDomain(registry.kinds.cutValue?.domain ?? "", exactCanonicalCutValueBytes));
		const exactCanonicalSuccessorAnchorPreimageBytes = buildSuccessorAnchorBytes(
			currentAnchor,
			cut,
			valueDigest,
			validatedRotation.nextSignerSetDigest,
			validatedRotation.nextProfileDigest
		);
		const successorAnchorDigest = hex(
			hashDomain(registry.kinds.epochAnchor?.domain ?? "", exactCanonicalSuccessorAnchorPreimageBytes)
		);
		return Object.freeze({
			exactCanonicalCutValueBytes: Uint8Array.from(exactCanonicalCutValueBytes),
			exactCanonicalSuccessorAnchorPreimageBytes: Uint8Array.from(exactCanonicalSuccessorAnchorPreimageBytes),
			ok: true as const,
			successorAnchorDigest,
			successorEpoch: material.currentEpoch + 1,
			valueDigest,
		});
	} catch {
		return failure("CUT_VALUE_MISMATCH");
	}
}

/**
 * Verifies q distinct signed vote carriers and assembles an exact canonical drp-seal-qc verified by verifySealQC.
 */
export function assembleSealQC(
	input: Readonly<{
		readonly authority: SealAuthority;
		readonly phase: "commit" | "prepare";
		readonly quorum: number;
		readonly round: number;
		readonly valueDigest: string;
		readonly votes: readonly CertifiedVoteCarrier[];
	}>
): Readonly<
	| { ok: false; reason: string }
	| {
			readonly exactCanonicalQcBytes: Uint8Array;
			readonly ok: true;
			readonly phase: "commit" | "prepare";
			readonly proposalHash: string;
			readonly qcDigest: string;
			readonly round: number;
			readonly signerIds: readonly string[];
			readonly valueDigest: string;
	  }
> {
	try {
		if (
			!plainRecord(input) ||
			(input.phase !== "prepare" && input.phase !== "commit") ||
			!safeInteger(input.quorum, 1) ||
			!safeInteger(input.round, 0) ||
			typeof input.valueDigest !== "string" ||
			!digestHex.test(input.valueDigest) ||
			!Array.isArray(input.votes)
		) {
			return failure("malformed-input");
		}
		const verifiedBySigner = new Map<
			string,
			Readonly<{ epoch: number; objectId: string; signatureHex: string; signerId: string; voteDigestHex: string }>
		>();
		for (const candidate of input.votes) {
			if (!plainRecord(candidate)) return failure("malformed-input");
			const preimage = copyExactBytes(candidate.exactCanonicalPreimageBytes);
			const signature = copyExactBytes(candidate.signature, 64, 64);
			if (preimage === undefined || signature === undefined) return failure("malformed-input");
			const verified = verifySealVoteCarrier({
				authority: input.authority,
				exactCanonicalPreimageBytes: preimage,
				signature,
			});
			if (!verified.ok) return failure(verified.reason);
			if (
				verified.phase !== input.phase ||
				verified.round !== input.round ||
				verified.valueDigest !== input.valueDigest
			) {
				return failure("vote-tuple-mismatch");
			}
			if (verifiedBySigner.has(verified.signerId)) return failure("duplicate-signer");
			const voteDigestHex = hex(hashDomain(registry.kinds.sealVote?.domain ?? "", preimage));
			verifiedBySigner.set(
				verified.signerId,
				Object.freeze({
					epoch: verified.epoch,
					objectId: verified.objectId,
					signatureHex: hex(signature),
					signerId: verified.signerId,
					voteDigestHex,
				})
			);
		}
		if (verifiedBySigner.size < input.quorum) return failure("incorrect-quorum");
		const selected = [...verifiedBySigner.values()]
			.sort((left, right) => compareUtf8(left.signerId, right.signerId))
			.slice(0, input.quorum);
		const first = selected[0];
		if (first === undefined) return failure("incorrect-quorum");
		const proposalHash = hex(
			hashDomain(
				registry.kinds.sealProposal?.domain ?? "",
				encodeCanonical({
					epoch: first.epoch,
					kind: "drp-seal-proposal",
					objectId: first.objectId,
					round: input.round,
					valueDigest: input.valueDigest,
				})
			)
		);
		const exactCanonicalQcBytes = encodeCanonical({
			epoch: first.epoch,
			kind: "drp-seal-qc",
			objectId: first.objectId,
			phase: input.phase,
			proposalDigest: input.valueDigest,
			proposalHash,
			round: input.round,
			votes: selected.map((entry) => ({
				signature: entry.signatureHex,
				signerId: entry.signerId,
				voteDigest: entry.voteDigestHex,
			})),
		});
		const qcVerified = verifySealQC({ authority: input.authority, exactCanonicalQcBytes });
		if (!qcVerified.ok) return failure(qcVerified.reason);
		return Object.freeze({
			exactCanonicalQcBytes: Uint8Array.from(exactCanonicalQcBytes),
			ok: true as const,
			phase: qcVerified.phase,
			proposalHash: qcVerified.proposalHash,
			qcDigest: qcVerified.qcDigest,
			round: qcVerified.round,
			signerIds: Object.freeze(selected.map((entry) => entry.signerId)),
			valueDigest: qcVerified.valueDigest,
		});
	} catch {
		return failure("malformed-input");
	}
}

/**
 * Builds and immediately verifies a governed ProposalBundle via verifyProposalBundle.
 */
export function buildProposalBundle(
	input: Readonly<{
		readonly authority: SealAuthority;
		readonly epoch: number;
		readonly exactCanonicalCutValueBytes: Uint8Array;
		readonly leaderVote: CertifiedVoteCarrier;
		readonly newRoundCertificate?: readonly CertifiedRoundChangeCarrier[];
		readonly objectId: string;
		readonly round: number;
	}>
): Readonly<
	| { ok: false; reason: string }
	| {
			readonly bundle: CertifiedProposalBundle;
			readonly ok: true;
			readonly proposalHash: string;
			readonly round: number;
			readonly selectedPrepareQcDigest: string | null;
			readonly valueDigest: string;
	  }
> {
	try {
		const cutBytes = copyExactBytes(input.exactCanonicalCutValueBytes);
		const votePreimage = copyExactBytes(input.leaderVote?.exactCanonicalPreimageBytes);
		const voteSignature = copyExactBytes(input.leaderVote?.signature, 64, 64);
		if (
			cutBytes === undefined ||
			votePreimage === undefined ||
			voteSignature === undefined ||
			!safeInteger(input.epoch, 0) ||
			!safeInteger(input.round, 0) ||
			typeof input.objectId !== "string"
		) {
			return failure("malformed-input");
		}
		const valueDigest = hex(hashDomain(registry.kinds.cutValue?.domain ?? "", cutBytes));
		const exactCanonicalProposalBytes = encodeCanonical({
			epoch: input.epoch,
			kind: "drp-seal-proposal",
			objectId: input.objectId,
			round: input.round,
			valueDigest,
		});
		const bundle: CertifiedProposalBundle = Object.freeze({
			exactCanonicalCutValueBytes: Uint8Array.from(cutBytes),
			exactCanonicalLeaderVotePreimageBytes: Uint8Array.from(votePreimage),
			exactCanonicalProposalBytes: Uint8Array.from(exactCanonicalProposalBytes),
			leaderVoteSignature: Uint8Array.from(voteSignature),
			...(input.newRoundCertificate === undefined
				? {}
				: {
						newRoundCertificate: Object.freeze(
							input.newRoundCertificate.map((carrier) =>
								Object.freeze({
									exactCanonicalRoundChangeBytes: Uint8Array.from(carrier.exactCanonicalRoundChangeBytes),
									signature: Uint8Array.from(carrier.signature),
								})
							)
						),
					}),
		});
		const verified = verifyProposalBundle({
			...bundle,
			authority: input.authority,
		});
		if (!verified.ok) return failure(verified.reason);
		return Object.freeze({
			bundle,
			ok: true as const,
			proposalHash: verified.proposalHash,
			round: verified.round,
			selectedPrepareQcDigest: verified.selectedPrepareQcDigest,
			valueDigest: verified.valueDigest,
		});
	} catch {
		return failure("malformed-input");
	}
}

/**
 * Verifies a CutValue and its q-of-N Ed25519 CommitQC against current CertifiedAnchorTrust,
 * derives the deterministic successor EpochAnchor, and mints the successor CertifiedAnchorTrust (epoch + 1).
 */
export function openCertifiedSuccessorTrust(
	input: Readonly<{
		readonly currentTrust: CertifiedAnchorTrust;
		readonly exactCanonicalCommitQcBytes: Uint8Array;
		readonly exactCanonicalCutValueBytes: Uint8Array;
	}>
): Readonly<
	| { ok: false; reason: string }
	| {
			readonly exactCanonicalSuccessorAnchorPreimageBytes: Uint8Array;
			readonly ok: true;
			readonly qcDigest: string;
			readonly round: number;
			readonly successorAnchorDigest: string;
			readonly trust: CertifiedAnchorTrust;
			readonly valueDigest: string;
	  }
> {
	try {
		if (!plainRecord(input)) return failure("CERTIFIED_VALUE_MISMATCH");
		const material = resolveCertifiedSealAuthorityMaterial(input.currentTrust);
		if (material === undefined) return failure("UNTRUSTED_CURRENT_ANCHOR");
		const currentAnchor = decodeExact(material.exactCanonicalCurrentAnchorPreimageBytes);
		const signers = decodeSignerRoster(material.exactCanonicalSignerSetBytes);
		if (!plainRecord(currentAnchor) || signers === undefined || signers.length === 0) {
			return failure("CERTIFIED_VALUE_MISMATCH");
		}
		const cutBytes = copyExactBytes(input.exactCanonicalCutValueBytes);
		const commitQcBytes = copyExactBytes(input.exactCanonicalCommitQcBytes);
		if (commitQcBytes === undefined || commitQcBytes.byteLength === 0) return failure("COMMIT_QC_REQUIRED");
		if (cutBytes === undefined) return failure("CERTIFIED_VALUE_MISMATCH");

		const cut = decodeExact(cutBytes);
		if (
			!plainRecord(cut) ||
			cut.kind !== "drp-hard-epoch-cut" ||
			cut.protocolMajor !== 3 ||
			cut.encodingVersion !== "drp-canonical-profile-1" ||
			cut.objectId !== material.objectId ||
			cut.epoch !== material.currentEpoch ||
			cut.previousAnchor !== material.currentAnchorDigest ||
			cut.previousCutDigest !== currentAnchor.cutDigest ||
			cut.previousHistoryRoot !== currentAnchor.historyRoot ||
			cut.previousHistorySize !== currentAnchor.historySize ||
			cut.blueprintDigest !== currentAnchor.blueprintDigest ||
			!safeInteger(cut.closeSetCount, 0) ||
			!safeInteger(cut.historySize, 0) ||
			!safeInteger(currentAnchor.historySize, 0) ||
			cut.historySize !== currentAnchor.historySize + cut.closeSetCount ||
			!Array.isArray(cut.nextSignerSet) ||
			!plainRecord(cut.parameters) ||
			hex(hashDomain("ts-drp/parameters/v3", encodeCanonical(cut.parameters))) !== currentAnchor.parametersDigest
		) {
			return failure("CERTIFIED_VALUE_MISMATCH");
		}
		if (Object.hasOwn(cut, "nextQuorum") && !safeInteger(cut.nextQuorum, 1, MAXIMUM_CERTIFIED_SIGNERS)) {
			return failure("INVALID_NEXT_QUORUM");
		}
		const nextSignerSetBytes = encodeCanonical(cut.nextSignerSet);
		const validatedRotation = validateCertifiedSignerRotation({
			exactCanonicalNextSignerSetBytes: nextSignerSetBytes,
			fallbackQuorum: material.quorum,
			...(Object.hasOwn(cut, "nextQuorum") ? { nextQuorum: cut.nextQuorum as number } : {}),
			profileId: material.profileId,
		});
		if (!validatedRotation.ok) {
			return failure(validatedRotation.reason);
		}
		const verifierAuthority = openSealAuthority({
			signerPublicKey: signers[0]!.publicKeyBytes,
			trust: input.currentTrust,
		});
		if (!verifierAuthority.ok) return failure("COMMIT_QC_REJECTED");
		const verified = verifySealQC({
			authority: verifierAuthority.authority,
			exactCanonicalQcBytes: commitQcBytes,
		});
		if (!verified.ok) return failure(verified.reason);
		if (verified.phase !== "commit") return failure("COMMIT_QC_REQUIRED");
		const valueDigest = hex(hashDomain(registry.kinds.cutValue?.domain ?? "", cutBytes));
		if (verified.valueDigest !== valueDigest) return failure("CERTIFIED_VALUE_MISMATCH");

		const exactCanonicalSuccessorAnchorPreimageBytes = buildSuccessorAnchorBytes(
			currentAnchor,
			cut,
			valueDigest,
			validatedRotation.nextSignerSetDigest,
			validatedRotation.nextProfileDigest
		);
		const successorAnchorDigest = hex(
			hashDomain(registry.kinds.epochAnchor?.domain ?? "", exactCanonicalSuccessorAnchorPreimageBytes)
		);
		const rotated =
			compareBytes(nextSignerSetBytes, material.exactCanonicalSignerSetBytes) !== 0 ||
			validatedRotation.nextQuorum !== material.quorum;
		const trust = mintCertifiedAnchorTrustSuccessor(
			input.currentTrust,
			exactCanonicalSuccessorAnchorPreimageBytes,
			rotated
				? Object.freeze({
						exactCanonicalNextProfileBytes: validatedRotation.exactCanonicalNextProfileBytes,
						exactCanonicalNextSignerSetBytes: validatedRotation.exactCanonicalNextSignerSetBytes,
						nextQuorum: validatedRotation.nextQuorum,
						nextSignerCount: validatedRotation.nextSignerCount,
					})
				: undefined
		);
		if (trust === undefined) return failure("CERTIFIED_VALUE_MISMATCH");
		return Object.freeze({
			exactCanonicalSuccessorAnchorPreimageBytes: Uint8Array.from(exactCanonicalSuccessorAnchorPreimageBytes),
			ok: true as const,
			qcDigest: verified.qcDigest,
			round: verified.round,
			successorAnchorDigest,
			trust,
			valueDigest,
		});
	} catch {
		return failure("CERTIFIED_VALUE_MISMATCH");
	}
}
