import {
	bytesToHex,
	canonicalDomainHashHex,
	copyBytes,
	isDigestHex,
	isValidIdentifier,
	isValidObjectId,
	signDomainPayload,
	validateAuthoritySet,
	verifyQuorumSignatures,
} from "./crypto.js";
import {
	type AuthorityChain,
	type AuthorityChainVerifyResult,
	type AuthorityHandoffLink,
	type AuthoritySet,
	type AuthoritySignature,
	type EpochSealCert,
	type EpochSealVerifyResult,
	type ObjectTrustPin,
	type ObservedAuthorityHandoff,
	SHARDING_DOMAINS,
} from "./types.js";

function isRecord(value: unknown): boolean {
	return typeof value === "object" && value !== null;
}

/** Extracts compact observed handoff watermarks from a verified authority chain. */
export function extractObservedAuthorityHandoffs(chain: AuthorityChain): readonly ObservedAuthorityHandoff[] {
	return chain.handoffs.map((link) => ({
		fromAuthorityEpoch: link.fromAuthorityEpoch,
		effectiveEpoch: link.effectiveEpoch,
		previousAuthorityDigest: link.previousAuthorityDigest,
		nextAuthorityDigest: link.nextAuthorityDigest,
	}));
}

/**
 * Checks a verified authority chain against previously observed handoffs for the same object.
 * Rejects forks of any observed handoff link AND rejects omitting an observed handoff whose
 * `effectiveEpoch <= targetEpoch`, while still allowing legitimate historical proofs for earlier epochs.
 */
export function verifyObservedAuthorityHandoffs(
	chain: AuthorityChain,
	observedHandoffs: readonly ObservedAuthorityHandoff[],
	targetEpoch: number
): string | null {
	if (!Array.isArray(observedHandoffs)) return "invalid-observed-handoffs";
	const commonLength = Math.min(observedHandoffs.length, chain.handoffs.length);
	for (let i = 0; i < commonLength; i++) {
		const observed = observedHandoffs[i];
		const link = chain.handoffs[i];
		if (!isRecord(observed) || !isRecord(link)) return "invalid-observed-handoffs";
		if (
			link.fromAuthorityEpoch !== observed.fromAuthorityEpoch ||
			link.effectiveEpoch !== observed.effectiveEpoch ||
			link.previousAuthorityDigest !== observed.previousAuthorityDigest ||
			link.nextAuthorityDigest !== observed.nextAuthorityDigest
		) {
			return "authority-handoff-chain-fork";
		}
	}
	if (chain.handoffs.length < observedHandoffs.length) {
		const firstOmitted = observedHandoffs[chain.handoffs.length];
		if (firstOmitted !== undefined && targetEpoch >= firstOmitted.effectiveEpoch) {
			return "authority-handoff-superseded";
		}
	}
	return null;
}

/** Merges a verified chain's handoffs into the monotonic observed-handoffs prefix for an object. */
export function mergeObservedAuthorityHandoffs(
	existing: readonly ObservedAuthorityHandoff[],
	chain: AuthorityChain
): readonly ObservedAuthorityHandoff[] {
	const incoming = extractObservedAuthorityHandoffs(chain);
	return incoming.length > existing.length ? incoming : existing;
}

export interface SignerKeyMaterial {
	readonly signerId: string;
	readonly secretKey: Uint8Array;
}

function canonicalAuthorityRecord(authority: AuthoritySet): Record<string, unknown> {
	const sortedSigners = [...authority.signers]
		.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
		.map((signer) => ({
			id: signer.id,
			publicKey: copyBytes(signer.publicKey),
		}));
	return {
		profile: authority.profile,
		quorum: authority.quorum,
		signers: sortedSigners,
	};
}

/** Deterministic SHA-256 digest of an authority set (order-independent over signer IDs). */
export function authoritySetDigest(authority: AuthoritySet): string {
	const err = validateAuthoritySet(authority);
	if (err !== null) throw new TypeError(`invalid authority set: ${err}`);
	return canonicalDomainHashHex(SHARDING_DOMAINS.authoritySet, canonicalAuthorityRecord(authority));
}

/**
 * Derives a creator-bound objectId deterministically from namespace + genesis creator public key + salt.
 * Any referencing object pinning this objectId can verify the genesis authority key directly from the ID.
 */
export function deriveCreatorBoundObjectId(namespace: string, creatorPublicKey: Uint8Array, salt: string): string {
	if (!isValidIdentifier(namespace)) throw new TypeError("invalid namespace");
	if (!isValidIdentifier(salt)) throw new TypeError("invalid salt");
	if (!(creatorPublicKey instanceof Uint8Array) || creatorPublicKey.byteLength !== 32) {
		throw new TypeError("creatorPublicKey must be a 32-byte Uint8Array");
	}
	const digest = canonicalDomainHashHex(SHARDING_DOMAINS.objectId, {
		namespace,
		creatorPublicKey: copyBytes(creatorPublicKey),
		salt,
	});
	return `${namespace}:${digest.slice(0, 32)}`;
}

export function verifyCreatorBoundObjectId(
	objectId: string,
	namespace: string,
	creatorPublicKey: Uint8Array,
	salt: string
): boolean {
	if (!isValidObjectId(objectId) || !isValidIdentifier(namespace) || !isValidIdentifier(salt)) return false;
	if (!(creatorPublicKey instanceof Uint8Array) || creatorPublicKey.byteLength !== 32) return false;
	try {
		return deriveCreatorBoundObjectId(namespace, creatorPublicKey, salt) === objectId;
	} catch {
		return false;
	}
}

export function createObjectTrustPin(input: {
	readonly objectId: string;
	readonly genesisEpoch?: number;
	readonly genesisAuthority: AuthoritySet;
	readonly creatorBoundNamespace?: string;
	readonly creatorBoundSalt?: string;
}): ObjectTrustPin {
	if (!isValidObjectId(input.objectId)) throw new TypeError("invalid objectId");
	const genesisEpoch = input.genesisEpoch ?? 0;
	if (!Number.isSafeInteger(genesisEpoch) || genesisEpoch < 0) {
		throw new TypeError("genesisEpoch must be a non-negative safe integer");
	}
	const authorityErr = validateAuthoritySet(input.genesisAuthority);
	if (authorityErr !== null) throw new TypeError(`invalid genesisAuthority: ${authorityErr}`);
	const hasNamespace = input.creatorBoundNamespace !== undefined;
	const hasSalt = input.creatorBoundSalt !== undefined;
	if (hasNamespace !== hasSalt) {
		throw new TypeError("creatorBoundNamespace and creatorBoundSalt must both be provided or both omitted");
	}
	if (input.creatorBoundNamespace !== undefined && input.creatorBoundSalt !== undefined) {
		const genesisSigner = input.genesisAuthority.signers[0];
		if (
			genesisSigner === undefined ||
			!verifyCreatorBoundObjectId(
				input.objectId,
				input.creatorBoundNamespace,
				genesisSigner.publicKey,
				input.creatorBoundSalt
			)
		) {
			throw new TypeError("objectId does not match creator-bound genesis derivation");
		}
	}
	return {
		objectId: input.objectId,
		genesisEpoch,
		genesisAuthority: {
			profile: input.genesisAuthority.profile,
			quorum: input.genesisAuthority.quorum,
			signers: input.genesisAuthority.signers.map((s) => ({ id: s.id, publicKey: copyBytes(s.publicKey) })),
		},
		...(input.creatorBoundNamespace !== undefined ? { creatorBoundNamespace: input.creatorBoundNamespace } : {}),
		...(input.creatorBoundSalt !== undefined ? { creatorBoundSalt: input.creatorBoundSalt } : {}),
	};
}

function handoffSigningPayload(link: Omit<AuthorityHandoffLink, "signatures">): Record<string, unknown> {
	return {
		objectId: link.objectId,
		fromAuthorityEpoch: link.fromAuthorityEpoch,
		effectiveEpoch: link.effectiveEpoch,
		previousAuthorityDigest: link.previousAuthorityDigest,
		nextAuthority: canonicalAuthorityRecord(link.nextAuthority),
		nextAuthorityDigest: link.nextAuthorityDigest,
	};
}

export function mintAuthorityHandoffLink(input: {
	readonly objectId: string;
	readonly fromAuthorityEpoch: number;
	readonly effectiveEpoch: number;
	readonly previousAuthority: AuthoritySet;
	readonly nextAuthority: AuthoritySet;
	readonly signers: readonly SignerKeyMaterial[];
}): AuthorityHandoffLink {
	if (!isValidObjectId(input.objectId)) throw new TypeError("invalid objectId");
	if (
		!Number.isSafeInteger(input.fromAuthorityEpoch) ||
		input.fromAuthorityEpoch < 0 ||
		!Number.isSafeInteger(input.effectiveEpoch) ||
		input.effectiveEpoch <= input.fromAuthorityEpoch
	) {
		throw new TypeError("effectiveEpoch must be strictly greater than fromAuthorityEpoch");
	}
	const previousAuthorityDigest = authoritySetDigest(input.previousAuthority);
	const nextAuthorityDigest = authoritySetDigest(input.nextAuthority);
	const unsigned: Omit<AuthorityHandoffLink, "signatures"> = {
		objectId: input.objectId,
		fromAuthorityEpoch: input.fromAuthorityEpoch,
		effectiveEpoch: input.effectiveEpoch,
		previousAuthorityDigest,
		nextAuthority: {
			profile: input.nextAuthority.profile,
			quorum: input.nextAuthority.quorum,
			signers: input.nextAuthority.signers.map((s) => ({ id: s.id, publicKey: copyBytes(s.publicKey) })),
		},
		nextAuthorityDigest,
	};
	const payload = handoffSigningPayload(unsigned);
	const signatures: AuthoritySignature[] = input.signers.map((signer) => ({
		signerId: signer.signerId,
		signature: signDomainPayload(SHARDING_DOMAINS.authorityHandoff, payload, signer.secretKey),
	}));
	const verified = verifyQuorumSignatures(
		SHARDING_DOMAINS.authorityHandoff,
		payload,
		signatures,
		input.previousAuthority
	);
	if (!verified.ok) throw new TypeError(`mintAuthorityHandoffLink failed quorum verification: ${verified.reason}`);
	return { ...unsigned, signatures };
}

/**
 * Verifies an object's trust pin + authority-handoff chain and resolves the active authority set
 * governing `targetEpoch`. Verification walks ONLY governance handoff links (O(handoffs)).
 */
export function verifyAuthorityChain(
	chain: AuthorityChain,
	expectedPin: ObjectTrustPin,
	targetEpoch: number,
	observedHandoffs?: readonly ObservedAuthorityHandoff[]
): AuthorityChainVerifyResult {
	if (!Number.isSafeInteger(targetEpoch) || targetEpoch < 0) {
		return { ok: false, reason: "invalid-target-epoch" };
	}
	if (!isRecord(expectedPin) || !isRecord(chain) || !isRecord(chain.pin) || !Array.isArray(chain.handoffs)) {
		return { ok: false, reason: "invalid-authority-chain-structure" };
	}
	const expectedErr = validateAuthoritySet(expectedPin.genesisAuthority);
	if (expectedErr !== null) return { ok: false, reason: `invalid-expected-pin:${expectedErr}` };
	if (chain.pin.objectId !== expectedPin.objectId) return { ok: false, reason: "object-id-mismatch" };
	if (chain.pin.genesisEpoch !== expectedPin.genesisEpoch) return { ok: false, reason: "genesis-epoch-mismatch" };

	const pinErr = validateAuthoritySet(chain.pin.genesisAuthority);
	if (pinErr !== null) return { ok: false, reason: `invalid-chain-pin:${pinErr}` };

	const expectedGenesisDigest = authoritySetDigest(expectedPin.genesisAuthority);
	const chainGenesisDigest = authoritySetDigest(chain.pin.genesisAuthority);
	if (expectedGenesisDigest !== chainGenesisDigest) {
		return { ok: false, reason: "genesis-authority-mismatch" };
	}

	if (expectedPin.creatorBoundNamespace !== undefined && expectedPin.creatorBoundSalt !== undefined) {
		if (
			chain.pin.creatorBoundNamespace !== expectedPin.creatorBoundNamespace ||
			chain.pin.creatorBoundSalt !== expectedPin.creatorBoundSalt
		) {
			return { ok: false, reason: "creator-bound-metadata-mismatch" };
		}
		const genesisSigner = chain.pin.genesisAuthority.signers[0];
		if (
			genesisSigner === undefined ||
			!verifyCreatorBoundObjectId(
				chain.pin.objectId,
				expectedPin.creatorBoundNamespace,
				genesisSigner.publicKey,
				expectedPin.creatorBoundSalt
			)
		) {
			return { ok: false, reason: "creator-bound-object-id-invalid" };
		}
	} else if (expectedPin.creatorBoundNamespace !== undefined || expectedPin.creatorBoundSalt !== undefined) {
		return { ok: false, reason: "creator-bound-metadata-incomplete" };
	}

	if (targetEpoch < chain.pin.genesisEpoch) {
		return { ok: false, reason: "target-epoch-before-genesis" };
	}

	let currentEpoch = chain.pin.genesisEpoch;
	let currentAuthority = chain.pin.genesisAuthority;
	let currentDigest = chainGenesisDigest;
	let activeEpoch = currentEpoch;
	let activeAuthority = currentAuthority;
	let activeDigest = currentDigest;
	let appliedHandoffs = 0;

	for (const link of chain.handoffs) {
		if (!isRecord(link)) return { ok: false, reason: "invalid-handoff-link" };
		if (link.objectId !== expectedPin.objectId) return { ok: false, reason: "handoff-object-id-mismatch" };
		if (link.fromAuthorityEpoch !== currentEpoch) return { ok: false, reason: "handoff-from-epoch-mismatch" };
		if (!Number.isSafeInteger(link.effectiveEpoch) || link.effectiveEpoch <= currentEpoch) {
			return { ok: false, reason: "handoff-effective-epoch-not-monotonic" };
		}
		if (link.previousAuthorityDigest !== currentDigest) {
			return { ok: false, reason: "handoff-previous-digest-mismatch" };
		}
		const nextErr = validateAuthoritySet(link.nextAuthority);
		if (nextErr !== null) return { ok: false, reason: `handoff-next-authority:${nextErr}` };
		const computedNextDigest = authoritySetDigest(link.nextAuthority);
		if (link.nextAuthorityDigest !== computedNextDigest) {
			return { ok: false, reason: "handoff-next-digest-mismatch" };
		}
		const payload = handoffSigningPayload({
			objectId: link.objectId,
			fromAuthorityEpoch: link.fromAuthorityEpoch,
			effectiveEpoch: link.effectiveEpoch,
			previousAuthorityDigest: link.previousAuthorityDigest,
			nextAuthority: link.nextAuthority,
			nextAuthorityDigest: link.nextAuthorityDigest,
		});
		const sigCheck = verifyQuorumSignatures(
			SHARDING_DOMAINS.authorityHandoff,
			payload,
			link.signatures,
			currentAuthority
		);
		if (!sigCheck.ok) return { ok: false, reason: `handoff-signature-invalid:${sigCheck.reason}` };

		currentEpoch = link.effectiveEpoch;
		currentAuthority = link.nextAuthority;
		currentDigest = computedNextDigest;
		if (link.effectiveEpoch <= targetEpoch) {
			activeEpoch = currentEpoch;
			activeAuthority = currentAuthority;
			activeDigest = currentDigest;
			appliedHandoffs++;
		}
	}

	if (observedHandoffs !== undefined) {
		const watermarkError = verifyObservedAuthorityHandoffs(chain, observedHandoffs, targetEpoch);
		if (watermarkError !== null) return { ok: false, reason: watermarkError };
	}

	return {
		ok: true,
		state: {
			objectId: expectedPin.objectId,
			authorityEpoch: activeEpoch,
			authority: activeAuthority,
			authorityDigest: activeDigest,
			handoffCount: appliedHandoffs,
		},
	};
}

function epochSealSigningPayload(cert: Omit<EpochSealCert, "signatures">): Record<string, unknown> {
	return {
		kind: cert.kind,
		version: cert.version,
		objectId: cert.objectId,
		epoch: cert.epoch,
		cutDigest: cert.cutDigest,
		aclDigest: cert.aclDigest,
		archiveIndexRoot: cert.archiveIndexRoot,
		archiveIndexSize: cert.archiveIndexSize,
		authorityEpoch: cert.authorityEpoch,
		authorityDigest: cert.authorityDigest,
	};
}

export function mintEpochSealCert(input: {
	readonly objectId: string;
	readonly epoch: number;
	readonly cutDigest: string;
	readonly aclDigest: string;
	readonly archiveIndexRoot: string;
	readonly archiveIndexSize: number;
	readonly authorityEpoch: number;
	readonly authority: AuthoritySet;
	readonly signers: readonly SignerKeyMaterial[];
}): EpochSealCert {
	if (!isValidObjectId(input.objectId)) throw new TypeError("invalid objectId");
	if (!Number.isSafeInteger(input.epoch) || input.epoch < 0) throw new TypeError("invalid epoch");
	if (!isDigestHex(input.cutDigest)) throw new TypeError("invalid cutDigest");
	if (!isDigestHex(input.aclDigest)) throw new TypeError("invalid aclDigest");
	if (!isDigestHex(input.archiveIndexRoot)) throw new TypeError("invalid archiveIndexRoot");
	if (!Number.isSafeInteger(input.archiveIndexSize) || input.archiveIndexSize < 0) {
		throw new TypeError("invalid archiveIndexSize");
	}
	if (!Number.isSafeInteger(input.authorityEpoch) || input.authorityEpoch < 0 || input.authorityEpoch > input.epoch) {
		throw new TypeError("invalid authorityEpoch");
	}
	const authorityDigest = authoritySetDigest(input.authority);
	const unsigned: Omit<EpochSealCert, "signatures"> = {
		kind: "ts-drp-epoch-seal-cert",
		version: 1,
		objectId: input.objectId,
		epoch: input.epoch,
		cutDigest: input.cutDigest,
		aclDigest: input.aclDigest,
		archiveIndexRoot: input.archiveIndexRoot,
		archiveIndexSize: input.archiveIndexSize,
		authorityEpoch: input.authorityEpoch,
		authorityDigest,
	};
	const payload = epochSealSigningPayload(unsigned);
	const signatures: AuthoritySignature[] = input.signers.map((signer) => ({
		signerId: signer.signerId,
		signature: signDomainPayload(SHARDING_DOMAINS.epochSeal, payload, signer.secretKey),
	}));
	const check = verifyQuorumSignatures(SHARDING_DOMAINS.epochSeal, payload, signatures, input.authority);
	if (!check.ok) throw new TypeError(`mintEpochSealCert failed quorum verification: ${check.reason}`);
	return { ...unsigned, signatures };
}

export function verifyEpochSealCert(
	cert: EpochSealCert,
	chain: AuthorityChain,
	expectedPin: ObjectTrustPin,
	observedHandoffs?: readonly ObservedAuthorityHandoff[]
): EpochSealVerifyResult {
	if (!isRecord(cert) || !isRecord(expectedPin)) {
		return { ok: false, reason: "invalid-seal-cert-header" };
	}
	if (cert.kind !== "ts-drp-epoch-seal-cert" || cert.version !== 1) {
		return { ok: false, reason: "invalid-seal-cert-header" };
	}
	if (cert.objectId !== expectedPin.objectId) return { ok: false, reason: "seal-object-id-mismatch" };
	if (!Number.isSafeInteger(cert.epoch) || cert.epoch < expectedPin.genesisEpoch) {
		return { ok: false, reason: "seal-epoch-invalid" };
	}
	if (!isDigestHex(cert.cutDigest) || !isDigestHex(cert.aclDigest) || !isDigestHex(cert.archiveIndexRoot)) {
		return { ok: false, reason: "seal-digest-invalid" };
	}
	if (!Number.isSafeInteger(cert.archiveIndexSize) || cert.archiveIndexSize < 0) {
		return { ok: false, reason: "seal-archive-index-size-invalid" };
	}
	const chainResult = verifyAuthorityChain(chain, expectedPin, cert.epoch, observedHandoffs);
	if (!chainResult.ok) return { ok: false, reason: `authority-chain-invalid:${chainResult.reason}` };
	if (cert.authorityEpoch !== chainResult.state.authorityEpoch) {
		return { ok: false, reason: "seal-authority-epoch-mismatch" };
	}
	if (cert.authorityDigest !== chainResult.state.authorityDigest) {
		return { ok: false, reason: "seal-authority-digest-mismatch" };
	}
	const payload = epochSealSigningPayload({
		kind: cert.kind,
		version: cert.version,
		objectId: cert.objectId,
		epoch: cert.epoch,
		cutDigest: cert.cutDigest,
		aclDigest: cert.aclDigest,
		archiveIndexRoot: cert.archiveIndexRoot,
		archiveIndexSize: cert.archiveIndexSize,
		authorityEpoch: cert.authorityEpoch,
		authorityDigest: cert.authorityDigest,
	});
	const sigResult = verifyQuorumSignatures(
		SHARDING_DOMAINS.epochSeal,
		payload,
		cert.signatures,
		chainResult.state.authority
	);
	if (!sigResult.ok) return { ok: false, reason: `seal-signature-invalid:${sigResult.reason}` };
	return { ok: true, cert, authority: chainResult.state };
}

export { bytesToHex };
