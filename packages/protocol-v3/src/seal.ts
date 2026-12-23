import { compareBytes, decodeCanonical, encodeCanonical, hashDomain } from "@ts-drp/canonical";

import type { CertifiedAnchorTrust, CurrentAnchorTrust } from "./index.js";
import { archiveAppendMatchesCut } from "./internal/creator-archive-append.js";
import { captureCreatorSnapshotRecoveryRoles, captureForwardPromotion } from "./internal/creator-forward-promotion.js";
import { verifyEd25519 } from "./internal/ed25519-verify.js";
import {
	resolveCertifiedSealAuthorityMaterial,
	resolveCreatorAnchorTrustMaterial,
} from "./internal/seal-authority-custody.js";
import { registerSealAuthorityIdentity } from "./internal/seal-authority-identity.js";
import { mintSealSigningRequest, type SealSigningRequest } from "./internal/seal-signing-request.js";
import {
	isRegisteredRoomParameterExtension,
	ROOM_AUTHOR_SEQUENCE_BLOCKS_PARAMETER,
	ROOM_AUTHOR_SEQUENCE_BLOCKS_VERSION,
} from "./room-parameters.js";
import registryJson from "../registry/registry-v1.json" with { type: "json" };

type SealPhase = "commit" | "prepare";

export const SEAL_CANONICAL_RECORD_MAX_BYTES = 65_536;

interface RegistryField {
	readonly const: unknown;
	readonly constraints: Readonly<Record<string, unknown>>;
	readonly name: string;
	readonly required: boolean;
	readonly sortRule: string | null;
	readonly type: string;
}

interface RegistryKind {
	readonly domain: string;
	readonly fields: readonly RegistryField[];
}

interface SealAuthorityState {
	readonly anchor: string;
	readonly epoch: number;
	readonly objectId: string;
	readonly publicKeys: ReadonlyMap<string, Uint8Array>;
	readonly quorum: number;
	readonly signerId: string;
}

interface VerifiedPrepareQC {
	readonly digest: string;
	readonly exactCanonicalQcBytes: Uint8Array;
	readonly round: number;
	readonly valueDigest: string;
}

declare const sealAuthorityBrand: unique symbol;

export interface SealAuthority {
	readonly [sealAuthorityBrand]: true;
}

const registry = registryJson as unknown as {
	readonly kinds: Readonly<Record<string, RegistryKind>>;
};
const authorityStates = new WeakMap<SealAuthority, SealAuthorityState>();
const verifiedPrepareQCs = new WeakMap<SealAuthority, VerifiedPrepareQC>();
const textEncoder = new TextEncoder();
const digestHex = /^[0-9a-f]{64}$/u;
const signatureHex = /^[0-9a-f]{128}$/u;
const intrinsicArrayBufferByteLength = Object.getOwnPropertyDescriptor(ArrayBuffer.prototype, "byteLength")?.get as (
	this: ArrayBuffer
) => number;
const intrinsicArrayBufferResizable = Object.getOwnPropertyDescriptor(ArrayBuffer.prototype, "resizable")?.get as
	| ((this: ArrayBuffer) => boolean)
	| undefined;
const typedArrayPrototype = Object.getPrototypeOf(Uint8Array.prototype) as object;
const intrinsicBuffer = Object.getOwnPropertyDescriptor(typedArrayPrototype, "buffer")?.get as (
	this: Uint8Array
) => ArrayBufferLike;
const intrinsicByteLength = Object.getOwnPropertyDescriptor(typedArrayPrototype, "byteLength")?.get as (
	this: Uint8Array
) => number;
const intrinsicByteOffset = Object.getOwnPropertyDescriptor(typedArrayPrototype, "byteOffset")?.get as (
	this: Uint8Array
) => number;

function copyExactBytes(
	value: unknown,
	expectedLength?: number,
	maximumLength = SEAL_CANONICAL_RECORD_MAX_BYTES
): Uint8Array {
	try {
		if (Object.getPrototypeOf(value) !== Uint8Array.prototype) throw new TypeError("invalid byte carrier");
		const bytes = value as Uint8Array;
		const byteLength = Reflect.apply(intrinsicByteLength, bytes, []) as number;
		if (byteLength > maximumLength || (expectedLength !== undefined && byteLength !== expectedLength)) {
			throw new TypeError("invalid byte carrier length");
		}
		if ((Reflect.apply(intrinsicByteOffset, bytes, []) as number) !== 0) throw new TypeError("invalid byte offset");
		const buffer = Reflect.apply(intrinsicBuffer, bytes, []) as ArrayBufferLike;
		if (Object.getPrototypeOf(buffer) !== ArrayBuffer.prototype) throw new TypeError("invalid byte buffer");
		if ((Reflect.apply(intrinsicArrayBufferByteLength, buffer, []) as number) !== byteLength) {
			throw new TypeError("invalid byte buffer length");
		}
		if (
			intrinsicArrayBufferResizable !== undefined &&
			(Reflect.apply(intrinsicArrayBufferResizable, buffer, []) as boolean)
		) {
			throw new TypeError("resizable byte buffer is unsupported");
		}
		// Copy the checked native backing view, never a caller-defined iterator.
		return new Uint8Array(new Uint8Array(buffer, 0, byteLength));
	} catch {
		throw new TypeError("invalid exact byte carrier");
	}
}

export type SealObservationKind = "qc" | "proposal" | "round-change";

/**
 * Captures bounded private observation bytes before asynchronous admission.
 * This is representation custody only: verification and durable currency checks
 * remain at their original transition owners. Certificate cardinality is the
 * genuine authority's quorum.
 * @param input - Authority, observation kind and candidate bytes.
 * @returns Detached observation or a typed refusal.
 */
export function captureSealObservationInput(
	input: Readonly<{
		authority: SealAuthority;
		kind: SealObservationKind;
		value: unknown;
	}>
):
	| Readonly<{ ok: true; value: Uint8Array | Readonly<Record<string, unknown>> }>
	| Readonly<{ ok: false; reason: string }> {
	try {
		const state = authorityStates.get(input.authority);
		if (state === undefined) return failure("untrusted-context");
		if (input.kind === "qc") return Object.freeze({ ok: true, value: copyExactBytes(input.value) });
		const captureRecord = (value: unknown, keys: readonly string[], exact = true): Record<string, unknown> => {
			if (!plainRecord(value) || (exact && !exactRecordKeys(value, keys)))
				throw new TypeError("invalid observation record");
			const record: Record<string, unknown> = {};
			for (const key of keys) {
				const descriptor = Object.getOwnPropertyDescriptor(value, key);
				if (descriptor === undefined || !("value" in descriptor)) throw new TypeError("observation accessor");
				record[key] = descriptor.value;
			}
			return record;
		};
		const roundChange = (value: unknown, exact = true): Readonly<Record<string, unknown>> => {
			const record = captureRecord(value, ["exactCanonicalRoundChangeBytes", "signature"], exact);
			return Object.freeze({
				exactCanonicalRoundChangeBytes: copyExactBytes(record.exactCanonicalRoundChangeBytes),
				signature: copyExactBytes(record.signature, 64, 64),
			});
		};
		if (input.kind === "round-change") return Object.freeze({ ok: true, value: roundChange(input.value) });
		if (input.kind !== "proposal") return failure("malformed-input");
		const keys = [
			"exactCanonicalCutValueBytes",
			"exactCanonicalLeaderVotePreimageBytes",
			"exactCanonicalProposalBytes",
			"leaderVoteSignature",
		];
		if (Object.getOwnPropertyDescriptor(input.value, "newRoundCertificate") !== undefined)
			keys.push("newRoundCertificate");
		const record = captureRecord(input.value, keys);
		let certificate: readonly Readonly<Record<string, unknown>>[] | undefined;
		if (keys.includes("newRoundCertificate")) {
			const array = record.newRoundCertificate;
			if (!Array.isArray(array) || Object.getPrototypeOf(array) !== Array.prototype || array.length !== state.quorum)
				throw new TypeError("invalid certificate cardinality");
			const entries: Readonly<Record<string, unknown>>[] = [];
			for (let index = 0; index < state.quorum; index++) {
				const descriptor = Object.getOwnPropertyDescriptor(array, String(index));
				if (descriptor === undefined || !("value" in descriptor)) throw new TypeError("certificate accessor/hole");
				// Original proposal verification projects only these two fields.
				// Do not retain unrelated nested metadata or narrow valid carriers.
				entries.push(roundChange(descriptor.value, false));
			}
			certificate = Object.freeze(entries);
		}
		return Object.freeze({
			ok: true,
			value: Object.freeze({
				exactCanonicalCutValueBytes: copyExactBytes(record.exactCanonicalCutValueBytes),
				exactCanonicalLeaderVotePreimageBytes: copyExactBytes(record.exactCanonicalLeaderVotePreimageBytes),
				exactCanonicalProposalBytes: copyExactBytes(record.exactCanonicalProposalBytes),
				leaderVoteSignature: copyExactBytes(record.leaderVoteSignature, 64, 64),
				...(certificate === undefined ? {} : { newRoundCertificate: certificate }),
			}),
		});
	} catch {
		return failure("malformed-input");
	}
}

function bytesToHex(bytes: Uint8Array): string {
	return Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
}

function hexToBytes(value: string): Uint8Array {
	if (value.length % 2 !== 0 || !/^[0-9a-f]+$/u.test(value)) throw new TypeError("invalid lowercase hex");
	return Uint8Array.from({ length: value.length / 2 }, (_, index) =>
		Number.parseInt(value.slice(index * 2, index * 2 + 2), 16)
	);
}

function plainRecord(value: unknown): value is Readonly<Record<string, unknown>> {
	if (value === null || typeof value !== "object" || Array.isArray(value)) return false;
	const prototype = Object.getPrototypeOf(value) as object | null;
	return prototype === Object.prototype || prototype === null;
}

function exactRecordKeys(value: Readonly<Record<string, unknown>>, expected: readonly string[]): boolean {
	const actual = Reflect.ownKeys(value);
	return (
		actual.every((key): key is string => typeof key === "string") &&
		actual.length === expected.length &&
		[...actual].sort().every((key, index) => key === [...expected].sort()[index])
	);
}

function wellFormedString(value: unknown, minimum = 0, maximum = Number.MAX_SAFE_INTEGER): value is string {
	if (typeof value !== "string" || value.length < minimum || value.length > maximum) return false;
	for (let index = 0; index < value.length; index++) {
		const code = value.charCodeAt(index);
		if (code >= 0xd800 && code <= 0xdbff) {
			const trailing = value.charCodeAt(++index);
			if (trailing < 0xdc00 || trailing > 0xdfff) return false;
		} else if (code >= 0xdc00 && code <= 0xdfff) return false;
	}
	return true;
}

function safeInteger(
	value: unknown,
	minimum = Number.MIN_SAFE_INTEGER,
	maximum = Number.MAX_SAFE_INTEGER
): value is number {
	return typeof value === "number" && Number.isSafeInteger(value) && value >= minimum && value <= maximum;
}

function numericConstraint(field: RegistryField, name: string, fallback: number): number {
	const candidate = field.constraints[name];
	return typeof candidate === "number" && Number.isSafeInteger(candidate) ? candidate : fallback;
}

function compareCodePoint(left: string, right: string): number {
	return compareBytes(textEncoder.encode(left), textEncoder.encode(right));
}

function validateSignerArray(value: unknown): boolean {
	if (!Array.isArray(value)) return false;
	let previous: string | undefined;
	const seen = new Set<string>();
	for (const signer of value) {
		if (!plainRecord(signer) || !exactRecordKeys(signer, ["publicKey", "signerId"])) return false;
		if (!wellFormedString(signer.signerId, 1, 512) || typeof signer.publicKey !== "string") return false;
		if (!digestHex.test(signer.publicKey) || seen.has(signer.signerId)) return false;
		if (previous !== undefined && compareCodePoint(previous, signer.signerId) >= 0) return false;
		seen.add(signer.signerId);
		previous = signer.signerId;
	}
	return true;
}

function validateSignedVotes(value: unknown): boolean {
	if (!Array.isArray(value) || value.length === 0) return false;
	let previous: string | undefined;
	const seen = new Set<string>();
	for (const vote of value) {
		if (!plainRecord(vote) || !exactRecordKeys(vote, ["signature", "signerId", "voteDigest"])) return false;
		if (!wellFormedString(vote.signerId, 1, 512)) return false;
		if (typeof vote.voteDigest !== "string" || !digestHex.test(vote.voteDigest)) return false;
		if (typeof vote.signature !== "string" || !signatureHex.test(vote.signature)) return false;
		if (seen.has(vote.signerId)) return false;
		if (previous !== undefined && compareCodePoint(previous, vote.signerId) >= 0) return false;
		seen.add(vote.signerId);
		previous = vote.signerId;
	}
	return true;
}

function validateRegisteredRecord(kindName: string, value: unknown): value is Readonly<Record<string, unknown>> {
	const kind = registry.kinds[kindName];
	if (kind === undefined || !plainRecord(value)) return false;
	const actualKeys = Reflect.ownKeys(value);
	const allowedKeys = kind.fields.map(({ name }) => name);
	if (
		actualKeys.some(
			(key) =>
				typeof key !== "string" ||
				(!allowedKeys.includes(key) &&
					// The parameters record's registered extensions (room-parameters.ts), and cutValue epoch-boundary activation (SB9).
					!(kindName === "parameters" && isRegisteredRoomParameterExtension(key, value[key])) &&
					!(
						kindName === "cutValue" &&
						key === ROOM_AUTHOR_SEQUENCE_BLOCKS_PARAMETER &&
						value[key] === ROOM_AUTHOR_SEQUENCE_BLOCKS_VERSION
					) &&
					!(kindName === "cutValue" && key === "nextQuorum" && safeInteger(value[key], 1, 8)))
		) ||
		kind.fields.some(({ name, required }) => required && !Object.hasOwn(value, name))
	) {
		return false;
	}
	for (const field of kind.fields) {
		if (!Object.hasOwn(value, field.name)) continue;
		const candidate = value[field.name];
		if (field.const !== null && !Object.is(candidate, field.const)) return false;
		switch (field.type) {
			case "string":
				if (
					!wellFormedString(
						candidate,
						numericConstraint(field, "minimumUtf16Units", 0),
						numericConstraint(field, "maximumUtf16Units", Number.MAX_SAFE_INTEGER)
					)
				)
					return false;
				break;
			case "enum": {
				const values = field.constraints.values;
				if (!Array.isArray(values) || !values.includes(candidate)) return false;
				break;
			}
			case "safe-integer":
				if (
					!safeInteger(
						candidate,
						numericConstraint(field, "minimum", Number.MIN_SAFE_INTEGER),
						numericConstraint(field, "maximum", Number.MAX_SAFE_INTEGER)
					)
				)
					return false;
				break;
			case "digest-hex":
				if (typeof candidate !== "string" || !digestHex.test(candidate)) return false;
				break;
			case "array<signer>":
				if (!validateSignerArray(candidate)) return false;
				break;
			case "parameters":
				if (!validateRegisteredRecord("parameters", candidate)) return false;
				break;
			case "forward-promotion":
				if (captureForwardPromotion(candidate) === undefined) return false;
				break;
			case "creator-snapshot-recovery-roles":
				if (captureCreatorSnapshotRecoveryRoles(candidate) === undefined) return false;
				break;
			case "creator-archive-append":
				if (!archiveAppendMatchesCut(candidate, value)) return false;
				break;
			case "array<signed-seal-vote>":
				if (!validateSignedVotes(candidate)) return false;
				break;
			case "seal-qc|null":
				if (candidate !== null && !validateRegisteredRecord("sealQC", candidate)) return false;
				break;
			default:
				return false;
		}
	}
	return true;
}

function decodeExactRecord(bytes: Uint8Array, kind: string): Readonly<Record<string, unknown>> | undefined {
	try {
		const decoded = decodeCanonical(bytes);
		if (!validateRegisteredRecord(kind, decoded)) return undefined;
		if (compareBytes(encodeCanonical(decoded), bytes) !== 0) return undefined;
		return decoded;
	} catch {
		return undefined;
	}
}

function failure(reason: string): Readonly<{ ok: false; reason: string }> {
	return Object.freeze({ ok: false as const, reason });
}

/**
 * Binds a finality public key to the unique signer ID in authenticated seal custody.
 * @param input - Certified or current creator trust capability and exact finality public key.
 * @returns Opaque seal authority or a typed failure.
 */
export function openSealAuthority(
	input: unknown
): Readonly<{ authority: SealAuthority; ok: true; signerId: string } | { ok: false; reason: string }> {
	try {
		if (!plainRecord(input) || !exactRecordKeys(input, ["signerPublicKey", "trust"])) return failure("malformed-input");
		const certified = resolveCertifiedSealAuthorityMaterial(input.trust as CertifiedAnchorTrust);
		const creator =
			certified === undefined ? resolveCreatorAnchorTrustMaterial(input.trust as CurrentAnchorTrust) : undefined;
		const material = certified ?? creator;
		if (material === undefined || !safeInteger(material.currentEpoch, 0)) {
			return failure("untrusted-context");
		}
		const signerPublicKey = copyExactBytes(input.signerPublicKey, 32, 32);
		const decodedSignerSet = decodeCanonical(material.exactCanonicalSignerSetBytes);
		if (!validateSignerArray(decodedSignerSet)) {
			return failure("invalid-signer-set");
		}
		const publicKeys = new Map<string, Uint8Array>();
		let signerId: string | undefined;
		for (const signer of decodedSignerSet as readonly Readonly<Record<string, unknown>>[]) {
			const publicKey = hexToBytes(signer.publicKey as string);
			publicKeys.set(signer.signerId as string, publicKey);
			if (compareBytes(publicKey, signerPublicKey) === 0) {
				if (signerId !== undefined) return failure("ambiguous-signer-key");
				signerId = signer.signerId as string;
			}
		}
		if (signerId === undefined) return failure("signer-not-authorized");
		const authority = Object.freeze({}) as unknown as SealAuthority;
		authorityStates.set(
			authority,
			Object.freeze({
				anchor: material.currentAnchorDigest,
				epoch: material.currentEpoch,
				objectId: material.objectId,
				publicKeys,
				quorum: material.quorum,
				signerId,
			})
		);
		registerSealAuthorityIdentity(
			authority,
			{
				anchor: material.currentAnchorDigest,
				epoch: material.currentEpoch,
				objectId: material.objectId,
				signerId,
			},
			material.quorum,
			signerPublicKey
		);
		return Object.freeze({ authority, ok: true as const, signerId });
	} catch {
		return failure("malformed-input");
	}
}

/**
 * Detached recovery material only for original private current-trust custody; not an authority mint.
 * @param trust - Original current-trust capability.
 * @returns Detached material from the original trust owner, or no material for a foreign capability.
 */
export function resolveSealRecoveryTrust(
	trust: CurrentAnchorTrust
): ReturnType<typeof resolveCreatorAnchorTrustMaterial> {
	return resolveCreatorAnchorTrustMaterial(trust);
}

/**
 * Authors the exact registered vote preimage for one certified CutValue.
 * @param input - Opaque authority, exact CutValue, phase, and round.
 * @returns Prepared vote material or a typed failure.
 */
export function prepareSealVote(
	input: Readonly<{
		authority: SealAuthority;
		exactCanonicalCutValueBytes: Uint8Array;
		phase: SealPhase;
		round: number;
	}>
): Readonly<
	| { ok: false; reason: string }
	| {
			anchor: string;
			exactCanonicalPreimageBytes: Uint8Array;
			objectId: string;
			ok: true;
			prepareQC: Readonly<{ digest: string; round: number; valueDigest: string }> | null;
			proposalHash: string;
			publicKey: Uint8Array;
			registeredDigest: Uint8Array;
			signingRequest: SealSigningRequest;
			signerId: string;
			valueDigest: string;
	  }
> {
	try {
		if (
			!plainRecord(input) ||
			!exactRecordKeys(input, ["authority", "exactCanonicalCutValueBytes", "phase", "round"])
		) {
			return failure("malformed-input");
		}
		const state = authorityStates.get(input.authority);
		if (state === undefined) return failure("untrusted-context");
		if ((input.phase !== "prepare" && input.phase !== "commit") || !safeInteger(input.round, 0)) {
			return failure("malformed-input");
		}
		const cutBytes = copyExactBytes(input.exactCanonicalCutValueBytes);
		const cut = decodeExactRecord(cutBytes, "cutValue");
		if (
			cut === undefined ||
			cut.objectId !== state.objectId ||
			cut.epoch !== state.epoch ||
			cut.previousAnchor !== state.anchor
		) {
			return failure("cut-binding-mismatch");
		}
		const valueDigest = bytesToHex(hashDomain(registry.kinds.cutValue?.domain ?? "", cutBytes));
		const proposalBytes = encodeCanonical({
			epoch: state.epoch,
			kind: "drp-seal-proposal",
			objectId: state.objectId,
			round: input.round,
			valueDigest,
		});
		const proposalHash = bytesToHex(hashDomain(registry.kinds.sealProposal?.domain ?? "", proposalBytes));
		const verifiedPrepareQC = verifiedPrepareQCs.get(input.authority);
		if (
			input.phase === "commit" &&
			(verifiedPrepareQC === undefined ||
				verifiedPrepareQC.round !== input.round ||
				verifiedPrepareQC.valueDigest !== valueDigest)
		) {
			return failure("prepare-qc-required");
		}
		const exactCanonicalPreimageBytes = encodeCanonical({
			epoch: state.epoch,
			kind: "drp-seal-vote",
			objectId: state.objectId,
			phase: input.phase,
			proposalDigest: valueDigest,
			proposalHash,
			round: input.round,
			signerId: state.signerId,
		});
		const registeredDigest = hashDomain(registry.kinds.sealVote?.domain ?? "", exactCanonicalPreimageBytes);
		return Object.freeze({
			anchor: state.anchor,
			exactCanonicalPreimageBytes: Uint8Array.from(exactCanonicalPreimageBytes),
			objectId: state.objectId,
			ok: true as const,
			proposalHash,
			prepareQC:
				verifiedPrepareQC?.valueDigest === valueDigest
					? Object.freeze({
							digest: verifiedPrepareQC.digest,
							round: verifiedPrepareQC.round,
							valueDigest: verifiedPrepareQC.valueDigest,
						})
					: null,
			publicKey: Uint8Array.from(state.publicKeys.get(state.signerId) as Uint8Array),
			registeredDigest: Uint8Array.from(registeredDigest),
			signingRequest: mintSealSigningRequest(registeredDigest, {
				objectId: state.objectId,
				epoch: state.epoch,
				round: input.round,
				signerId: state.signerId,
				publicKey: state.publicKeys.get(state.signerId) as Uint8Array,
			}),
			signerId: state.signerId,
			valueDigest,
		});
	} catch {
		return failure("malformed-input");
	}
}

function voteSignatureFailure(
	state: SealAuthorityState,
	signerId: string,
	bytes: Uint8Array,
	signature: Uint8Array
): string | undefined {
	const publicKey = state.publicKeys.get(signerId);
	if (publicKey === undefined) return "unauthorized-signer";
	return verifyEd25519(signature, hashDomain(registry.kinds.sealVote?.domain ?? "", bytes), publicKey)
		? undefined
		: "invalid-signature";
}

/**
 * Authenticates one original registered vote without manufacturing a quorum certificate.
 * @param input - Original authority and exact signed vote carrier.
 * @returns Authenticated vote identity or the original typed refusal.
 */
export function verifySealVoteCarrier(
	input: Readonly<{
		authority: SealAuthority;
		exactCanonicalPreimageBytes: Uint8Array;
		signature: Uint8Array;
	}>
): Readonly<
	| { ok: false; reason: string }
	| {
			ok: true;
			epoch: number;
			objectId: string;
			phase: SealPhase;
			round: number;
			signerId: string;
			valueDigest: string;
	  }
> {
	try {
		if (!plainRecord(input) || !exactRecordKeys(input, ["authority", "exactCanonicalPreimageBytes", "signature"]))
			return failure("malformed-input");
		const state = authorityStates.get(input.authority);
		if (state === undefined) return failure("untrusted-context");
		const bytes = copyExactBytes(input.exactCanonicalPreimageBytes);
		const vote = decodeExactRecord(bytes, "sealVote");
		if (
			vote === undefined ||
			vote.objectId !== state.objectId ||
			vote.epoch !== state.epoch ||
			!safeInteger(vote.round, 0) ||
			(vote.phase !== "prepare" && vote.phase !== "commit") ||
			typeof vote.signerId !== "string" ||
			typeof vote.proposalDigest !== "string"
		)
			return failure("vote-tuple-mismatch");
		const expected = bytesToHex(
			hashDomain(
				registry.kinds.sealProposal?.domain ?? "",
				encodeCanonical({
					epoch: state.epoch,
					kind: "drp-seal-proposal",
					objectId: state.objectId,
					round: vote.round,
					valueDigest: vote.proposalDigest,
				})
			)
		);
		if (vote.proposalHash !== expected) return failure("proposal-hash-mismatch");
		const reason = voteSignatureFailure(state, vote.signerId, bytes, copyExactBytes(input.signature, 64, 64));
		return reason === undefined
			? Object.freeze({
					ok: true as const,
					epoch: state.epoch,
					objectId: state.objectId,
					phase: vote.phase,
					round: vote.round,
					signerId: vote.signerId,
					valueDigest: vote.proposalDigest,
				})
			: failure(reason);
	} catch {
		return failure("malformed-input");
	}
}

/**
 * Verifies one exact seal QC against certified signer custody.
 * @param input - Opaque authority and exact canonical QC bytes.
 * @returns Verified QC identity or a typed failure.
 */
export function verifySealQC(
	input: Readonly<{ authority: SealAuthority; exactCanonicalQcBytes: Uint8Array }>
): Readonly<
	| { ok: false; reason: string }
	| { ok: true; phase: SealPhase; proposalHash: string; qcDigest: string; round: number; valueDigest: string }
> {
	try {
		if (!plainRecord(input) || !exactRecordKeys(input, ["authority", "exactCanonicalQcBytes"])) {
			return failure("malformed-input");
		}
		const state = authorityStates.get(input.authority);
		if (state === undefined) return failure("untrusted-context");
		const qcBytes = copyExactBytes(input.exactCanonicalQcBytes);
		const qc = decodeExactRecord(qcBytes, "sealQC");
		if (
			qc === undefined ||
			qc.objectId !== state.objectId ||
			qc.epoch !== state.epoch ||
			!safeInteger(qc.round, 0) ||
			(qc.phase !== "prepare" && qc.phase !== "commit") ||
			typeof qc.proposalDigest !== "string" ||
			typeof qc.proposalHash !== "string"
		) {
			return failure("qc-binding-mismatch");
		}
		const expectedProposalHash = bytesToHex(
			hashDomain(
				registry.kinds.sealProposal?.domain ?? "",
				encodeCanonical({
					epoch: state.epoch,
					kind: "drp-seal-proposal",
					objectId: state.objectId,
					round: qc.round,
					valueDigest: qc.proposalDigest,
				})
			)
		);
		if (qc.proposalHash !== expectedProposalHash) return failure("proposal-hash-mismatch");
		const votes = qc.votes as readonly Readonly<Record<string, unknown>>[];
		if (votes.length !== state.quorum) return failure("incorrect-quorum");
		const seenSigners = new Set<string>();
		for (const vote of votes) {
			if (typeof vote.signerId !== "string" || seenSigners.has(vote.signerId)) {
				return failure("duplicate-signer");
			}
			seenSigners.add(vote.signerId);
			const publicKey = state.publicKeys.get(vote.signerId as string);
			if (publicKey === undefined) return failure("unauthorized-signer");
			const preimage = encodeCanonical({
				epoch: state.epoch,
				kind: "drp-seal-vote",
				objectId: state.objectId,
				phase: qc.phase,
				proposalDigest: qc.proposalDigest,
				proposalHash: qc.proposalHash,
				round: qc.round,
				signerId: vote.signerId,
			});
			const digest = hashDomain(registry.kinds.sealVote?.domain ?? "", preimage);
			if (bytesToHex(digest) !== vote.voteDigest) return failure("vote-tuple-mismatch");
			const reason = voteSignatureFailure(state, vote.signerId, preimage, hexToBytes(vote.signature as string));
			if (reason !== undefined) return failure(reason);
		}
		const qcDigest = bytesToHex(hashDomain(registry.kinds.sealQC?.domain ?? "", qcBytes));
		if (qc.phase === "prepare") {
			const existing = verifiedPrepareQCs.get(input.authority);
			if (existing !== undefined && existing.round === qc.round && existing.valueDigest !== qc.proposalDigest) {
				return failure("conflicting-prepare-qc");
			}
			if (
				existing === undefined ||
				qc.round > existing.round ||
				(qc.round === existing.round && qcDigest < existing.digest)
			) {
				const verified = Object.freeze({
					digest: qcDigest,
					exactCanonicalQcBytes: Uint8Array.from(qcBytes),
					round: qc.round,
					valueDigest: qc.proposalDigest,
				});
				verifiedPrepareQCs.set(input.authority, verified);
			}
		}
		const verifiedResult = {
			ok: true as const,
			phase: qc.phase as SealPhase,
			proposalHash: qc.proposalHash,
			round: qc.round,
			valueDigest: qc.proposalDigest,
		};
		Object.defineProperty(verifiedResult, "qcDigest", {
			configurable: false,
			enumerable: false,
			value: qcDigest,
			writable: false,
		});
		return Object.freeze(verifiedResult as typeof verifiedResult & Readonly<{ qcDigest: string }>);
	} catch {
		return failure("malformed-input");
	}
}

function verifySealQCWithoutRetaining(
	authority: SealAuthority,
	exactCanonicalQcBytes: Uint8Array
): ReturnType<typeof verifySealQC> {
	const previous = verifiedPrepareQCs.get(authority);
	verifiedPrepareQCs.delete(authority);
	try {
		return verifySealQC({ authority, exactCanonicalQcBytes });
	} finally {
		if (previous === undefined) verifiedPrepareQCs.delete(authority);
		else verifiedPrepareQCs.set(authority, previous);
	}
}

/**
 * Authors one registered round-change record from certified epoch-zero custody.
 * @param input - Authority, target round, and optional complete prepare QC bytes.
 * @returns Prepared signed-record material or a typed failure.
 */
export function prepareRoundChange(
	input: Readonly<{ authority: SealAuthority; highestPrepareQC: Uint8Array | null; round: number }>
): Readonly<
	| { ok: false; reason: string }
	| {
			exactCanonicalPreimageBytes: Uint8Array;
			ok: true;
			publicKey: Uint8Array;
			registeredDigest: Uint8Array;
			signingRequest: SealSigningRequest;
			signerId: string;
	  }
> {
	try {
		if (!plainRecord(input) || !exactRecordKeys(input, ["authority", "highestPrepareQC", "round"])) {
			return failure("malformed-input");
		}
		const state = authorityStates.get(input.authority);
		if (state === undefined) return failure("untrusted-context");
		if (!safeInteger(input.round, 1)) return failure("malformed-input");
		let highestPrepareQC: Readonly<Record<string, unknown>> | null = null;
		if (input.highestPrepareQC !== null) {
			const bytes = copyExactBytes(input.highestPrepareQC);
			const verified = verifySealQC({ authority: input.authority, exactCanonicalQcBytes: bytes });
			if (!verified.ok || verified.phase !== "prepare")
				return failure(verified.ok ? "prepare-qc-required" : verified.reason);
			if (verified.round >= input.round) return failure("nested-qc-round-invalid");
			highestPrepareQC = decodeExactRecord(bytes, "sealQC") ?? null;
			if (highestPrepareQC === null) return failure("invalid-prepare-qc");
		}
		const exactCanonicalPreimageBytes = encodeCanonical({
			anchor: state.anchor,
			epoch: state.epoch,
			highestPrepareQC,
			kind: "drp-round-change",
			objectId: state.objectId,
			phase: "round-change",
			round: input.round,
			signerId: state.signerId,
		});
		const registeredDigest = hashDomain(registry.kinds.roundChange?.domain ?? "", exactCanonicalPreimageBytes);
		return Object.freeze({
			exactCanonicalPreimageBytes: Uint8Array.from(exactCanonicalPreimageBytes),
			ok: true as const,
			publicKey: Uint8Array.from(state.publicKeys.get(state.signerId) as Uint8Array),
			registeredDigest: Uint8Array.from(registeredDigest),
			signingRequest: mintSealSigningRequest(registeredDigest, {
				objectId: state.objectId,
				epoch: state.epoch,
				round: input.round,
				signerId: state.signerId,
				publicKey: state.publicKeys.get(state.signerId) as Uint8Array,
			}),
			signerId: state.signerId,
		});
	} catch {
		return failure("malformed-input");
	}
}

/**
 * Verifies a registered round-change carrier and its complete nested prepare QC.
 * @param input - Authority, exact preimage bytes, and Ed25519 signature.
 * @returns Certified round-change identity or a typed failure.
 */
export function verifyRoundChange(
	input: Readonly<{ authority: SealAuthority; exactCanonicalRoundChangeBytes: Uint8Array; signature: Uint8Array }>
): Readonly<
	| { ok: false; reason: string }
	| {
			highestPrepareQcDigest: string | null;
			highestPrepareQcBytes: Uint8Array | null;
			highestPrepareQcRound: number | null;
			highestPrepareQcValueDigest: string | null;
			ok: true;
			quorum: number;
			registeredDigest: Uint8Array;
			round: number;
			signerCount: number;
			signerId: string;
	  }
> {
	try {
		if (!plainRecord(input) || !exactRecordKeys(input, ["authority", "exactCanonicalRoundChangeBytes", "signature"])) {
			return failure("malformed-input");
		}
		const state = authorityStates.get(input.authority);
		if (state === undefined) return failure("untrusted-context");
		const bytes = copyExactBytes(input.exactCanonicalRoundChangeBytes);
		const signature = copyExactBytes(input.signature, 64, 64);
		const decoded = decodeExactRecord(bytes, "roundChange");
		if (
			decoded === undefined ||
			decoded.objectId !== state.objectId ||
			decoded.epoch !== state.epoch ||
			decoded.anchor !== state.anchor ||
			!safeInteger(decoded.round, 1) ||
			typeof decoded.signerId !== "string"
		) {
			return failure("round-change-binding-mismatch");
		}
		const publicKey = state.publicKeys.get(decoded.signerId);
		if (publicKey === undefined) return failure("unauthorized-signer");
		const registeredDigest = hashDomain(registry.kinds.roundChange?.domain ?? "", bytes);
		if (!verifyEd25519(signature, registeredDigest, publicKey)) {
			return failure("invalid-signature");
		}
		let highestPrepareQcBytes: Uint8Array | null = null;
		let highestPrepareQcDigest: string | null = null;
		let highestPrepareQcRound: number | null = null;
		let highestPrepareQcValueDigest: string | null = null;
		if (decoded.highestPrepareQC !== null) {
			highestPrepareQcBytes = encodeCanonical(decoded.highestPrepareQC);
			const verified = verifySealQCWithoutRetaining(input.authority, highestPrepareQcBytes);
			if (!verified.ok || verified.phase !== "prepare" || verified.round >= decoded.round) {
				return failure("nested-qc-round-invalid");
			}
			highestPrepareQcDigest = verified.qcDigest;
			highestPrepareQcRound = verified.round;
			highestPrepareQcValueDigest = verified.valueDigest;
		}
		return Object.freeze({
			highestPrepareQcDigest,
			highestPrepareQcBytes: highestPrepareQcBytes === null ? null : Uint8Array.from(highestPrepareQcBytes),
			highestPrepareQcRound,
			highestPrepareQcValueDigest,
			ok: true as const,
			quorum: state.quorum,
			registeredDigest: Uint8Array.from(registeredDigest),
			round: decoded.round,
			signerCount: state.publicKeys.size,
			signerId: decoded.signerId,
		});
	} catch {
		return failure("malformed-input");
	}
}

/**
 * Verifies the full CutValue/proposal/leader-vote/new-round bundle.
 * @param input - Exact governed proposal bundle and certified authority.
 * @returns Verified proposal identity or a typed failure.
 */
export function verifyProposalBundle(input: Readonly<Record<string, unknown>>): Readonly<
	| { ok: false; reason: string }
	| {
			ok: true;
			proposalHash: string;
			round: number;
			selectedPrepareQcDigest: string | null;
			valueDigest: string;
	  }
> {
	try {
		if (!plainRecord(input)) return failure("malformed-input");
		const allowedKeys = [
			"authority",
			"exactCanonicalCutValueBytes",
			"exactCanonicalLeaderVotePreimageBytes",
			"exactCanonicalProposalBytes",
			"leaderVoteSignature",
		];
		if (input.newRoundCertificate !== undefined) allowedKeys.push("newRoundCertificate");
		if (!exactRecordKeys(input, allowedKeys)) return failure("malformed-input");
		const authority = input.authority as SealAuthority;
		const state = authorityStates.get(authority);
		if (state === undefined) return failure("untrusted-context");
		const cutBytes = copyExactBytes(input.exactCanonicalCutValueBytes);
		const cut = decodeExactRecord(cutBytes, "cutValue");
		const proposalBytes = copyExactBytes(input.exactCanonicalProposalBytes);
		const proposal = decodeExactRecord(proposalBytes, "sealProposal");
		if (
			cut === undefined ||
			proposal === undefined ||
			cut.objectId !== state.objectId ||
			cut.epoch !== state.epoch ||
			cut.previousAnchor !== state.anchor ||
			proposal.objectId !== state.objectId ||
			proposal.epoch !== state.epoch ||
			!safeInteger(proposal.round, 0)
		) {
			return failure("proposal-binding-mismatch");
		}
		const valueDigest = bytesToHex(hashDomain(registry.kinds.cutValue?.domain ?? "", cutBytes));
		if (proposal.valueDigest !== valueDigest) return failure("cut-value-digest-mismatch");
		const proposalHash = bytesToHex(hashDomain(registry.kinds.sealProposal?.domain ?? "", proposalBytes));
		const voteBytes = copyExactBytes(input.exactCanonicalLeaderVotePreimageBytes);
		const vote = decodeExactRecord(voteBytes, "sealVote");
		const signerIds = [...state.publicKeys.keys()].sort(compareCodePoint);
		const leader = signerIds[(proposal.round as number) % signerIds.length];
		if (
			vote === undefined ||
			vote.objectId !== state.objectId ||
			vote.epoch !== state.epoch ||
			vote.round !== proposal.round ||
			vote.phase !== "prepare" ||
			vote.proposalDigest !== valueDigest ||
			vote.proposalHash !== proposalHash ||
			vote.signerId !== leader
		) {
			return failure("leader-vote-binding-mismatch");
		}
		const leaderKey = leader === undefined ? undefined : state.publicKeys.get(leader);
		const voteDigest = hashDomain(registry.kinds.sealVote?.domain ?? "", voteBytes);
		if (
			leaderKey === undefined ||
			!verifyEd25519(copyExactBytes(input.leaderVoteSignature, 64, 64), voteDigest, leaderKey)
		) {
			return failure("proposal-authentication-failed");
		}
		if ((proposal.round as number) === 0) {
			if (input.newRoundCertificate !== undefined) return failure("unexpected-new-round-certificate");
		} else {
			if (!Array.isArray(input.newRoundCertificate) || input.newRoundCertificate.length !== state.quorum) {
				return failure("insufficient-new-round-certificate");
			}
			const seen = new Set<string>();
			let selected: Readonly<{ digest: string; round: number; valueDigest: string }> | undefined;
			for (const carrier of input.newRoundCertificate) {
				if (!plainRecord(carrier)) return failure("malformed-new-round-certificate");
				const verified = verifyRoundChange({
					authority,
					exactCanonicalRoundChangeBytes: carrier.exactCanonicalRoundChangeBytes as Uint8Array,
					signature: carrier.signature as Uint8Array,
				});
				if (!verified.ok || verified.round !== proposal.round || seen.has(verified.signerId)) {
					return failure(verified.ok ? "new-round-certificate-conflict" : verified.reason);
				}
				seen.add(verified.signerId);
				if (
					verified.highestPrepareQcDigest !== null &&
					verified.highestPrepareQcRound !== null &&
					verified.highestPrepareQcValueDigest !== null
				) {
					const candidate = Object.freeze({
						digest: verified.highestPrepareQcDigest,
						round: verified.highestPrepareQcRound,
						valueDigest: verified.highestPrepareQcValueDigest,
					});
					if (selected !== undefined && selected.round === candidate.round) {
						if (selected.valueDigest !== candidate.valueDigest) {
							return failure("new-round-certificate-conflict");
						}
						if (candidate.digest < selected.digest) selected = candidate;
					} else if (selected === undefined || candidate.round > selected.round) {
						selected = candidate;
					}
				}
			}
			if (selected !== undefined && selected.valueDigest !== valueDigest) {
				return failure("proposal-value-does-not-match-highest-qc");
			}
			return Object.freeze({
				ok: true as const,
				proposalHash,
				round: proposal.round as number,
				selectedPrepareQcDigest: selected?.digest ?? null,
				valueDigest,
			});
		}
		return Object.freeze({
			ok: true as const,
			proposalHash,
			round: proposal.round as number,
			selectedPrepareQcDigest: null,
			valueDigest,
		});
	} catch {
		return failure("malformed-input");
	}
}
