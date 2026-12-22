import { deepCloneCanonical, encodeCanonical, hashDomain } from "@ts-drp/canonical";
import {
	authorizeLatchedApplicationWrite,
	type LatchedAclGroup,
	type LatchedAclSnapshot,
	type OpenCanonicalLatchedAclResult,
	openCanonicalLatchedAclSnapshot,
} from "@ts-drp/protocol-v3/latched-acl";

import { verifyEpochSealCert } from "./authority-chain.js";
import { bytesToHex, copyBytes, isDigestHex } from "./crypto.js";
import type { AuthorityChain, EpochSealCert, GuildStateCert, ObjectTrustPin, VerifiedAuthorityState } from "./types.js";

/** Domain `openCanonicalLatchedAclSnapshot` hashes the exact canonical ACL bytes under. */
const LATCHED_ACL_DOMAIN = "ts-drp/latched-acl/v3";
/** Version-3 ACLs open only under this profile; versions 1 and 2 open only without it. */
const SETTLEMENT_PROFILE_ID = "creator-trusted-settlement-v1";

/** Canonical bytes, digest and validated snapshot of one guild ACL. */
export interface EncodedGuildAcl {
	readonly acl: LatchedAclSnapshot;
	readonly aclDigest: string;
	readonly exactCanonicalAclBytes: Uint8Array;
}

/** One authority handoff a verifier has already seen proven for a guild. */
export interface ObservedGuildHandoff {
	readonly effectiveEpoch: number;
	readonly nextAuthorityDigest: string;
}

export interface MintGuildStateCertInput {
	readonly guildObjectId: string;
	readonly guildEpoch: number;
	readonly acl: LatchedAclSnapshot;
	readonly sealCert: EpochSealCert;
	readonly authorityChain: AuthorityChain;
}

export interface VerifyGuildStateCertOptions {
	/** Rollback floor: a cert below this guild epoch is refused as `stale-guild-epoch`. */
	readonly minAcceptedGuildEpoch?: number;
	/**
	 * Handoffs this verifier already knows, oldest first. A chain carries no proof that it is complete, so a superseded
	 * key can present one that omits its own replacement. Only a verifier that remembers the handoff can refuse it.
	 */
	readonly observedHandoffs?: readonly ObservedGuildHandoff[];
}

export type VerifiedGuildStateCert = Readonly<{
	readonly ok: true;
	readonly cert: GuildStateCert;
	readonly acl: LatchedAclSnapshot;
	readonly verifiedAuthority: VerifiedAuthorityState;
}>;

export type GuildStateCertVerifyResult =
	| VerifiedGuildStateCert
	| Readonly<{ readonly ok: false; readonly reason: string }>;

/** Results `verifyGuildStateCert` itself produced; a look-alike object grants no roles. */
const verifiedCerts = new WeakSet<object>();

function refuse(reason: string): Readonly<{ ok: false; reason: string }> {
	return Object.freeze({ ok: false, reason });
}

/** Freezes a detached value and everything in it, except the contents of byte arrays. */
export function deepFreeze<T>(value: T): T {
	if (typeof value !== "object" || value === null || ArrayBuffer.isView(value) || Object.isFrozen(value)) return value;
	for (const child of Object.values(value)) deepFreeze(child);
	return Object.freeze(value);
}

function latchedAclDigest(exactCanonicalAclBytes: Uint8Array): string {
	return bytesToHex(hashDomain(LATCHED_ACL_DOMAIN, exactCanonicalAclBytes));
}

// Opens guild ACL bytes under whichever settlement profile their version needs. The version is part of the bytes the
// sealed digest commits to, and each profile refuses the other's versions, so at most one attempt can succeed.
function openGuildAcl(
	exactCanonicalLatchedAclBytes: Uint8Array,
	expectedAclDigest: string,
	expectedEpoch: number,
	expectedObjectId: string
): OpenCanonicalLatchedAclResult {
	const input = { exactCanonicalLatchedAclBytes, expectedAclDigest, expectedEpoch, expectedObjectId };
	const legacy = openCanonicalLatchedAclSnapshot(input);
	if (legacy.ok) return legacy;
	const settlement = openCanonicalLatchedAclSnapshot({ ...input, expectedProfileId: SETTLEMENT_PROFILE_ID });
	return settlement.ok ? settlement : legacy;
}

function observedHandoffFailure(
	chain: AuthorityChain,
	guildEpoch: number,
	observed: readonly ObservedGuildHandoff[]
): string | null {
	for (const [index, known] of observed.entries()) {
		const presented = chain.handoffs[index];
		if (presented === undefined) {
			// An omitted handoff matters only once it governs the sealed epoch.
			return known.effectiveEpoch <= guildEpoch ? "guild-authority-superseded" : null;
		}
		if (
			presented.effectiveEpoch !== known.effectiveEpoch ||
			presented.nextAuthorityDigest !== known.nextAuthorityDigest
		) {
			return "guild-authority-chain-fork";
		}
	}
	return null;
}

/**
 * Encodes a guild ACL snapshot and derives the digest a guild epoch seal commits to.
 * @param snapshot - Guild ACL for one sealed epoch.
 * @returns The canonical bytes, their digest, and the validated snapshot.
 * @throws {TypeError} When the snapshot is not a valid latched ACL.
 */
export function encodeCanonicalGuildAclSnapshot(snapshot: LatchedAclSnapshot): EncodedGuildAcl {
	const exactCanonicalAclBytes = encodeCanonical(snapshot);
	const aclDigest = latchedAclDigest(exactCanonicalAclBytes);
	const opened = openGuildAcl(exactCanonicalAclBytes, aclDigest, snapshot.epoch, snapshot.objectId);
	if (!opened.ok) throw new TypeError(`invalid guild ACL snapshot: ${opened.reason}`);
	return Object.freeze({ acl: opened.snapshot, aclDigest, exactCanonicalAclBytes });
}

/**
 * Binds a guild ACL to the epoch seal that commits to it, and verifies the result before returning it.
 * @param input - Guild identity, sealed epoch, ACL, seal, and authority chain.
 * @returns A verified certificate detached from the input.
 * @throws {TypeError} When the ACL is invalid or the certificate would not verify.
 */
export function mintGuildStateCert(input: MintGuildStateCertInput): GuildStateCert {
	const { aclDigest, exactCanonicalAclBytes } = encodeCanonicalGuildAclSnapshot(input.acl);
	const result = verifyGuildStateCert(
		{
			kind: "ts-drp-guild-state-cert",
			version: 1,
			guildObjectId: input.guildObjectId,
			guildEpoch: input.guildEpoch,
			aclDigest,
			exactCanonicalAclBytes,
			sealCert: input.sealCert,
			authorityChain: input.authorityChain,
		},
		input.authorityChain.pin
	);
	if (!result.ok) throw new TypeError(`mintGuildStateCert failed verification: ${result.reason}`);
	return result.cert;
}

/**
 * Verifies a guild certificate against the trust root the referencing object pinned. Never throws.
 *
 * With no `observedHandoffs`, a chain that omits a later handoff verifies: nothing in the certificate reveals the
 * omission. Callers that keep state should pass what they have observed.
 * @param cert - Untrusted certificate.
 * @param pinnedGuildTrust - Trust root pinned when the referencing object was created.
 * @param options - Rollback floor and handoffs already observed.
 * @returns The detached certificate with its opened ACL and authority, or the reason it was refused.
 */
export function verifyGuildStateCert(
	cert: GuildStateCert,
	pinnedGuildTrust: ObjectTrustPin,
	options: VerifyGuildStateCertOptions = {}
): GuildStateCertVerifyResult {
	try {
		// Every check below reads this private copy, so the caller cannot change a byte between checks.
		const detached = deepCloneCanonical(cert) as GuildStateCert;
		if (detached.kind !== "ts-drp-guild-state-cert" || detached.version !== 1) {
			return refuse("invalid-guild-state-cert-header");
		}
		if (detached.guildObjectId !== pinnedGuildTrust.objectId) return refuse("guild-object-id-mismatch");
		if (!Number.isSafeInteger(detached.guildEpoch) || detached.guildEpoch < 0) return refuse("invalid-guild-epoch");
		if (!isDigestHex(detached.aclDigest)) return refuse("invalid-guild-acl-digest");

		const floor = options.minAcceptedGuildEpoch;
		if (floor !== undefined) {
			if (!Number.isSafeInteger(floor) || floor < 0) return refuse("invalid-min-accepted-guild-epoch");
			if (detached.guildEpoch < floor) return refuse("stale-guild-epoch");
		}

		const seal = verifyEpochSealCert(detached.sealCert, detached.authorityChain, pinnedGuildTrust);
		if (!seal.ok) return refuse(`guild-seal-invalid:${seal.reason}`);
		if (detached.sealCert.epoch !== detached.guildEpoch) return refuse("guild-seal-epoch-mismatch");
		if (detached.sealCert.aclDigest !== detached.aclDigest) return refuse("guild-seal-acl-digest-mismatch");
		const handoffFailure = observedHandoffFailure(
			detached.authorityChain,
			detached.guildEpoch,
			options.observedHandoffs ?? []
		);
		if (handoffFailure !== null) return refuse(handoffFailure);

		const aclBytes = copyBytes(detached.exactCanonicalAclBytes);
		if (latchedAclDigest(aclBytes) !== detached.aclDigest) return refuse("guild-acl-digest-mismatch");
		const opened = openGuildAcl(aclBytes, detached.aclDigest, detached.guildEpoch, pinnedGuildTrust.objectId);
		if (!opened.ok) return refuse(`guild-acl-invalid:${opened.reason}`);

		const verified: VerifiedGuildStateCert = Object.freeze({
			ok: true,
			cert: deepFreeze(detached),
			acl: opened.snapshot,
			verifiedAuthority: deepFreeze(seal.authority),
		});
		verifiedCerts.add(verified);
		return verified;
	} catch {
		return refuse("malformed-guild-state-cert");
	}
}

/**
 * Reads the groups a validated guild ACL lists for an author.
 * @param acl - Validated guild ACL.
 * @param author - Authenticated author (64 lowercase hex characters).
 * @returns The author's groups; empty when the author is not a member.
 */
export function guildAclGroups(acl: LatchedAclSnapshot, author: string): readonly LatchedAclGroup[] {
	return acl.members.find((member) => member.author === author)?.groups ?? [];
}

/**
 * Decides whether an author holds at least one of the required groups in a validated guild ACL. `writer` follows the
 * protocol's own write rule, so every member of a permissionless guild may write.
 * @param acl - Validated guild ACL.
 * @param author - Authenticated author.
 * @param requiredGroups - Groups of which any one suffices; an empty list authorizes nobody.
 * @returns Whether the author is authorized.
 */
export function isAuthorAuthorizedByGuildAcl(
	acl: LatchedAclSnapshot,
	author: string,
	requiredGroups: readonly LatchedAclGroup[]
): boolean {
	const groups = guildAclGroups(acl, author);
	return requiredGroups.some((group) => {
		if (group !== "writer") return groups.includes(group);
		const decision = authorizeLatchedApplicationWrite({ author, snapshot: acl });
		return decision.ok && decision.authorized;
	});
}

/**
 * Reads an author's groups from a verified guild certificate.
 * @param verifiedCert - Successful result of `verifyGuildStateCert`; anything else yields no groups.
 * @param author - Authenticated author.
 * @returns The author's groups; empty when the author is not a member.
 */
export function resolveDelegatedGuildMemberGroups(
	verifiedCert: VerifiedGuildStateCert,
	author: string
): readonly LatchedAclGroup[] {
	return verifiedCerts.has(verifiedCert) ? guildAclGroups(verifiedCert.acl, author) : [];
}

/**
 * Decides whether an author holds at least one of the required groups in a verified guild certificate.
 * @param verifiedCert - Successful result of `verifyGuildStateCert`; anything else authorizes nobody.
 * @param author - Authenticated author.
 * @param requiredGroups - Groups of which any one suffices; an empty list authorizes nobody.
 * @returns Whether the author is authorized.
 */
export function isAuthorAuthorizedInGuild(
	verifiedCert: VerifiedGuildStateCert,
	author: string,
	requiredGroups: readonly LatchedAclGroup[]
): boolean {
	return verifiedCerts.has(verifiedCert) && isAuthorAuthorizedByGuildAcl(verifiedCert.acl, author, requiredGroups);
}
