import { ed25519 } from "@noble/curves/ed25519.js";
import { decodeCanonical, deepCloneCanonical, encodeCanonical, hashDomain } from "@ts-drp/canonical";
import {
	authorizeLatchedApplicationWrite,
	type LatchedAclMember,
	type LatchedAclOperation,
	type LatchedAclSnapshot,
	openCanonicalLatchedAclSnapshot,
	stageLatchedAclOperations,
} from "@ts-drp/protocol-v3/latched-acl";
import { describe, expect, it } from "vitest";

import {
	authoritySetDigest,
	createObjectTrustPin,
	deriveCreatorBoundObjectId,
	mintAuthorityHandoffLink,
	mintEpochSealCert,
	type SignerKeyMaterial,
} from "../packages/sharding/src/authority-chain.js";
import {
	admitChannelOperation,
	advanceChannelGuildCert,
	applyChannelOperation,
	type ChannelTransitionResult,
	createDelegatedChannelBlueprintAdapter,
	createDelegatedChannelState,
	type DelegatedChannelOperation,
	type DelegatedChannelState,
	hydrateDelegatedChannelState,
} from "../packages/sharding/src/channel-blueprint.js";
import { bytesToHex, signDomainPayload } from "../packages/sharding/src/crypto.js";
import {
	encodeCanonicalGuildAclSnapshot,
	isAuthorAuthorizedInGuild,
	mintGuildStateCert,
	resolveDelegatedGuildMemberGroups,
	type VerifiedGuildStateCert,
	verifyGuildStateCert,
} from "../packages/sharding/src/guild-delegation.js";
import {
	type AuthorityHandoffLink,
	type AuthoritySet,
	type EpochSealCert,
	type GuildStateCert,
	type ObjectTrustPin,
	SHARDING_DOMAINS,
} from "../packages/sharding/src/types.js";

interface Key extends SignerKeyMaterial {
	readonly author: string;
	readonly publicKey: Uint8Array;
}

function digestOf(label: string): string {
	return bytesToHex(hashDomain("track-s-s1-test", new TextEncoder().encode(label)));
}

function key(signerId: string): Key {
	const secretKey = hashDomain("track-s-s1-test-key", new TextEncoder().encode(signerId));
	const publicKey = ed25519.getPublicKey(secretKey);
	return { author: bytesToHex(publicKey), publicKey, secretKey, signerId };
}

function bft(quorum: number, keys: readonly Key[]): AuthoritySet {
	return {
		profile: "bft-quorum",
		quorum,
		signers: keys.map(({ publicKey, signerId }) => ({ id: signerId, publicKey })),
	};
}

const creator = key("creator");
const alice = key("alice");
const bob = key("bob");
const referee = key("referee");
const outsider = key("outsider");
const council = [key("council-1"), key("council-2"), key("council-3"), key("council-4")] as const;
const [c1, c2, c3, c4] = council;

const NAMESPACE = "guild";
const SALT = "s1";
const GUILD_ID = deriveCreatorBoundObjectId(NAMESPACE, creator.publicKey, SALT);
const CHANNEL_ID = "channel:general";
const creatorAuthority: AuthoritySet = {
	profile: "creator-certified",
	quorum: 1,
	signers: [{ id: creator.signerId, publicKey: creator.publicKey }],
};
const twoOfThree = bft(2, [c1, c2, c3]);
const threeOfFour = bft(3, council);

function creatorPin(): ObjectTrustPin {
	return createObjectTrustPin({
		creatorBoundNamespace: NAMESPACE,
		creatorBoundSalt: SALT,
		genesisAuthority: creatorAuthority,
		objectId: GUILD_ID,
	});
}

const pin = creatorPin();

function aclAt(epoch: number, overrides: Partial<LatchedAclSnapshot> = {}): LatchedAclSnapshot {
	const members: LatchedAclMember[] = [
		{ author: creator.author, finalityKey: null, groups: ["admin", "writer"] },
		{ author: alice.author, finalityKey: null, groups: ["writer"] },
		{ author: bob.author, finalityKey: null, groups: ["writer"] },
		{ author: referee.author, finalityKey: null, groups: ["referee"] },
	];
	members.sort((left, right) => (left.author < right.author ? -1 : 1));
	return {
		epoch,
		kind: "drp-v3-latched-acl",
		members,
		objectId: GUILD_ID,
		permissionless: false,
		version: 2,
		...overrides,
	};
}

function nextAcl(snapshot: LatchedAclSnapshot, operations: readonly LatchedAclOperation[] = []): LatchedAclSnapshot {
	const staged = stageLatchedAclOperations({ operations, snapshot });
	if (!staged.ok) throw new Error(staged.reason);
	return staged.next;
}

function revokeWriter(target: Key): LatchedAclOperation {
	return { actor: creator.author, group: "writer", kind: "revoke", target: target.author };
}

interface SealInput {
	readonly aclDigest: string;
	readonly authority?: AuthoritySet;
	readonly authorityEpoch?: number;
	readonly epoch: number;
	readonly objectId?: string;
	readonly signers?: readonly Key[];
}

function seal(input: SealInput): EpochSealCert {
	return mintEpochSealCert({
		aclDigest: input.aclDigest,
		archiveIndexRoot: digestOf(`archive-${input.epoch}`),
		archiveIndexSize: input.epoch,
		authority: input.authority ?? creatorAuthority,
		authorityEpoch: input.authorityEpoch ?? 0,
		cutDigest: digestOf(`cut-${input.epoch}`),
		epoch: input.epoch,
		objectId: input.objectId ?? GUILD_ID,
		signers: input.signers ?? [creator],
	});
}

interface CertInput {
	readonly authority?: AuthoritySet;
	readonly authorityEpoch?: number;
	readonly handoffs?: readonly AuthorityHandoffLink[];
	readonly signers?: readonly Key[];
}

function certFor(acl: LatchedAclSnapshot, input: CertInput = {}): GuildStateCert {
	const { handoffs = [], ...sealInput } = input;
	return mintGuildStateCert({
		acl,
		authorityChain: { handoffs, pin },
		guildEpoch: acl.epoch,
		guildObjectId: GUILD_ID,
		sealCert: seal({ ...sealInput, aclDigest: encodeCanonicalGuildAclSnapshot(acl).aclDigest, epoch: acl.epoch }),
	});
}

// Signs a seal body with real keys but without the minting checks, as an attacker would.
function signSeal(cert: EpochSealCert, signers: readonly Key[]): EpochSealCert {
	const { signatures: _signatures, ...payload } = cert;
	return {
		...payload,
		signatures: signers.map(({ secretKey, signerId }) => ({
			signature: signDomainPayload(SHARDING_DOMAINS.epochSeal, payload, secretKey),
			signerId,
		})),
	};
}

function handoff(
	fromAuthorityEpoch: number,
	effectiveEpoch: number,
	previousAuthority: AuthoritySet,
	nextAuthority: AuthoritySet,
	signers: readonly Key[]
): AuthorityHandoffLink {
	return mintAuthorityHandoffLink({
		effectiveEpoch,
		fromAuthorityEpoch,
		nextAuthority,
		objectId: GUILD_ID,
		previousAuthority,
		signers,
	});
}

function verified(cert: GuildStateCert): VerifiedGuildStateCert {
	const result = verifyGuildStateCert(cert, pin);
	if (!result.ok) throw new Error(result.reason);
	return result;
}

function channel(cert?: GuildStateCert): DelegatedChannelState {
	return createDelegatedChannelState({
		channelObjectId: CHANNEL_ID,
		guildTrustPin: pin,
		requiredGroups: { "set-topic": ["admin", "referee"] },
		...(cert === undefined ? {} : { initialGuildCert: cert }),
	});
}

function accept(result: ChannelTransitionResult): DelegatedChannelState {
	if (!result.ok) throw new Error(result.reason);
	return result.state;
}

function post(messageId: string, body = "hello"): DelegatedChannelOperation {
	return { action: "post-message", body, messageId };
}

const refused = (reason: string): Readonly<{ ok: false; reason: string }> => ({ ok: false, reason });
const REVOKED = refused("author-revoked-or-unauthorized");

describe("Track S S1: guild trust root", () => {
	it("pins a creator-bound guild objectId at channel creation", () => {
		const state = channel();
		expect(state.config.guildTrustPin).toEqual(pin);
		expect(state.config.guildTrustPin.objectId).toBe(GUILD_ID);
		expect(Object.isFrozen(state)).toBe(true);
		expect(Object.isFrozen(state.config.guildTrustPin.genesisAuthority.signers)).toBe(true);
	});

	it("refuses a pin whose objectId does not derive from its genesis key", () => {
		const forged: ObjectTrustPin = {
			...pin,
			genesisAuthority: {
				profile: "creator-certified",
				quorum: 1,
				signers: [{ id: creator.signerId, publicKey: outsider.publicKey }],
			},
		};
		expect(() => createDelegatedChannelState({ channelObjectId: CHANNEL_ID, guildTrustPin: forged })).toThrow(
			"creator-bound genesis derivation"
		);
	});

	it("refuses invalid channel configuration", () => {
		expect(() => createDelegatedChannelState({ channelObjectId: GUILD_ID, guildTrustPin: pin })).toThrow("pin itself");
		expect(() => createDelegatedChannelState({ channelObjectId: "", guildTrustPin: pin })).toThrow("channelObjectId");
		expect(() =>
			createDelegatedChannelState({
				channelObjectId: CHANNEL_ID,
				guildTrustPin: pin,
				requiredGroups: { "post-message": [] },
			})
		).toThrow("requiredGroups");
	});

	it("does not share the caller's key bytes", () => {
		const mutable = creatorPin();
		const state = createDelegatedChannelState({ channelObjectId: CHANNEL_ID, guildTrustPin: mutable });
		mutable.genesisAuthority.signers[0]?.publicKey.fill(0);
		expect(advanceChannelGuildCert(state, certFor(aclAt(0))).ok).toBe(true);
	});
});

describe("Track S S1: canonical guild ACL", () => {
	it("produces bytes and a digest protocol-v3 opens itself", () => {
		const cert = certFor(aclAt(0));
		const opened = openCanonicalLatchedAclSnapshot({
			exactCanonicalLatchedAclBytes: cert.exactCanonicalAclBytes,
			expectedAclDigest: cert.aclDigest,
			expectedEpoch: 0,
			expectedObjectId: GUILD_ID,
		});
		if (!opened.ok) throw new Error(opened.reason);
		expect(decodeCanonical(cert.exactCanonicalAclBytes)).toEqual(aclAt(0));
		expect(opened.snapshot).toEqual(verified(cert).acl);
		expect(authorizeLatchedApplicationWrite({ author: alice.author, snapshot: opened.snapshot })).toEqual({
			authorized: true,
			ok: true,
		});
	});

	it("carries version-3 settlement ACLs", () => {
		const acl = aclAt(0, { version: 3 });
		expect(verified(certFor(acl)).acl).toEqual(acl);
	});

	it("carries a version-3 ACL larger than the legacy byte limit", () => {
		const members = Array.from(
			{ length: 200 },
			(_unused, index): LatchedAclMember => ({
				author: digestOf(`member-${index}`),
				finalityKey: null,
				groups: ["admin", "writer"],
			})
		).sort((left, right) => (left.author < right.author ? -1 : 1));
		const cert = certFor(aclAt(0, { members, version: 3 }));
		expect(cert.exactCanonicalAclBytes.byteLength).toBeGreaterThan(8192);
		expect(verified(cert).acl.members).toHaveLength(200);
	});

	it("refuses to encode an invalid snapshot", () => {
		expect(() => encodeCanonicalGuildAclSnapshot(aclAt(0, { members: [] }))).toThrow("invalid guild ACL snapshot");
		expect(() => encodeCanonicalGuildAclSnapshot(aclAt(0, { members: [...aclAt(0).members].reverse() }))).toThrow(
			"invalid guild ACL snapshot"
		);
	});

	it("refuses to mint a certificate its own seal does not back", () => {
		const { aclDigest } = encodeCanonicalGuildAclSnapshot(aclAt(0));
		const authorityChain = { handoffs: [], pin };
		const base = { acl: aclAt(0), authorityChain, guildEpoch: 0, guildObjectId: GUILD_ID };
		expect(() => mintGuildStateCert({ ...base, sealCert: seal({ aclDigest, epoch: 1 }) })).toThrow(
			"guild-seal-epoch-mismatch"
		);
		expect(() => mintGuildStateCert({ ...base, sealCert: seal({ aclDigest: digestOf("x"), epoch: 0 }) })).toThrow(
			"guild-seal-acl-digest-mismatch"
		);
		expect(() =>
			mintGuildStateCert({ ...base, guildObjectId: "guild:other", sealCert: seal({ aclDigest, epoch: 0 }) })
		).toThrow("guild-object-id-mismatch");
	});
});

describe("Track S S1: delegated roles", () => {
	it("resolves groups and authorizes any one required group", () => {
		const result = verified(certFor(aclAt(0)));
		expect(resolveDelegatedGuildMemberGroups(result, creator.author)).toEqual(["admin", "writer"]);
		expect(resolveDelegatedGuildMemberGroups(result, referee.author)).toEqual(["referee"]);
		expect(resolveDelegatedGuildMemberGroups(result, outsider.author)).toEqual([]);
		expect(isAuthorAuthorizedInGuild(result, alice.author, ["writer"])).toBe(true);
		expect(isAuthorAuthorizedInGuild(result, alice.author, ["admin", "referee"])).toBe(false);
		expect(isAuthorAuthorizedInGuild(result, referee.author, ["admin", "referee"])).toBe(true);
		expect(isAuthorAuthorizedInGuild(result, creator.author, [])).toBe(false);
	});

	it("grants nothing to an object that only looks like a verified result", () => {
		const lookAlike = { ...verified(certFor(aclAt(0))) };
		expect(resolveDelegatedGuildMemberGroups(lookAlike, creator.author)).toEqual([]);
		expect(isAuthorAuthorizedInGuild(lookAlike, creator.author, ["admin"])).toBe(false);
	});

	it("follows protocol-v3 write semantics in a permissionless guild", () => {
		const result = verified(certFor(aclAt(0, { permissionless: true })));
		expect(isAuthorAuthorizedInGuild(result, referee.author, ["writer"])).toBe(true);
		expect(isAuthorAuthorizedInGuild(result, outsider.author, ["writer"])).toBe(false);
		expect(isAuthorAuthorizedInGuild(result, referee.author, ["admin"])).toBe(false);
	});

	it("admits members by role and rejects non-members", () => {
		const state = channel(certFor(aclAt(0)));
		expect(admitChannelOperation(state, alice.author, post("m1"))).toEqual({
			groups: ["writer"],
			guildEpoch: 0,
			ok: true,
		});
		expect(admitChannelOperation(state, outsider.author, post("m1"))).toEqual(REVOKED);
		expect(admitChannelOperation(state, referee.author, post("m1"))).toEqual(REVOKED);
		const topic: DelegatedChannelOperation = { action: "set-topic", topic: "raid night" };
		expect(applyChannelOperation(state, alice.author, topic)).toEqual(REVOKED);
		expect(accept(applyChannelOperation(state, referee.author, topic)).topic).toEqual({
			author: referee.author,
			guildEpoch: 0,
			text: "raid night",
		});
	});

	it("refuses role-gated operations until a guild certificate is observed", () => {
		expect(applyChannelOperation(channel(), creator.author, post("m1"))).toEqual(
			refused("guild-state-cert-not-observed")
		);
	});
});

describe("Track S S1: revocation propagates within one guild epoch", () => {
	const acl0 = aclAt(0);
	const acl1 = nextAcl(acl0, [revokeWriter(alice)]);
	const cert0 = certFor(acl0);
	const cert1 = certFor(acl1);

	it("rejects the revoked member's next write and still admits the others", () => {
		const before = accept(applyChannelOperation(channel(cert0), alice.author, post("a1")));
		expect(acl1.epoch).toBe(acl0.epoch + 1);

		const after = accept(applyChannelOperation(before, outsider.author, { action: "update-guild-cert", cert: cert1 }));
		expect(after.latestGuildEpoch).toBe(1);
		expect(applyChannelOperation(after, alice.author, post("a2"))).toEqual(REVOKED);
		const final = accept(applyChannelOperation(after, bob.author, post("b1")));
		expect(final.messages).toEqual([
			{ author: alice.author, body: "hello", guildEpoch: 0, messageId: "a1" },
			{ author: bob.author, body: "hello", guildEpoch: 1, messageId: "b1" },
		]);
		expect(before.messages).toHaveLength(1);
	});

	it("refuses to roll back to the pre-revocation certificate", () => {
		const after = accept(advanceChannelGuildCert(channel(cert0), cert1));
		expect(advanceChannelGuildCert(after, cert0)).toEqual(refused("stale-guild-epoch"));
		expect(applyChannelOperation(after, alice.author, { action: "update-guild-cert", cert: cert0 })).toEqual(
			refused("stale-guild-epoch")
		);
		expect(applyChannelOperation(after, alice.author, post("a2"))).toEqual(REVOKED);
	});

	it("refuses a second ACL for the epoch it already holds", () => {
		const after = accept(advanceChannelGuildCert(channel(cert0), cert1));
		const unrevoked = certFor(nextAcl(acl0));
		expect(unrevoked.guildEpoch).toBe(1);
		expect(advanceChannelGuildCert(after, unrevoked)).toEqual(refused("guild-epoch-equivocation"));
	});

	it("treats a repeated certificate as a no-op and can skip epochs", () => {
		const after = accept(advanceChannelGuildCert(channel(cert0), cert1));
		expect(accept(advanceChannelGuildCert(after, cert1))).toBe(after);
		const cert3 = certFor(nextAcl(nextAcl(acl1)));
		expect(accept(advanceChannelGuildCert(after, cert3)).latestGuildEpoch).toBe(3);
	});

	it("applies the caller's rollback floor", () => {
		expect(verifyGuildStateCert(cert0, pin, { minAcceptedGuildEpoch: 1 })).toEqual(refused("stale-guild-epoch"));
		expect(verifyGuildStateCert(cert1, pin, { minAcceptedGuildEpoch: 1 }).ok).toBe(true);
		expect(verifyGuildStateCert(cert1, pin, { minAcceptedGuildEpoch: Number.NaN })).toEqual(
			refused("invalid-min-accepted-guild-epoch")
		);
	});
});

describe("Track S S1: tampered and cross-guild certificates fail closed", () => {
	const cert = certFor(aclAt(1));
	const promoted = encodeCanonicalGuildAclSnapshot(
		aclAt(1, {
			members: aclAt(1).members.map((member) =>
				member.author === alice.author ? { ...member, groups: ["admin", "writer"] } : member
			),
		})
	);
	const flipped = Uint8Array.from(cert.exactCanonicalAclBytes);
	flipped[flipped.length - 1] = (flipped[flipped.length - 1] ?? 0) ^ 1;
	const otherGuild = "guild:other";
	const otherAcl = encodeCanonicalGuildAclSnapshot(aclAt(1, { objectId: otherGuild }));
	const epochZeroAcl = encodeCanonicalGuildAclSnapshot(aclAt(0));

	const cases: readonly (readonly [name: string, cert: unknown, reason: string])[] = [
		["flipped ACL byte", { ...cert, exactCanonicalAclBytes: flipped }, "guild-acl-digest-mismatch"],
		[
			"substituted ACL bytes",
			{ ...cert, exactCanonicalAclBytes: promoted.exactCanonicalAclBytes },
			"guild-acl-digest-mismatch",
		],
		[
			"substituted ACL bytes with their own digest",
			{ ...cert, aclDigest: promoted.aclDigest, exactCanonicalAclBytes: promoted.exactCanonicalAclBytes },
			"guild-seal-acl-digest-mismatch",
		],
		[
			"substituted digest in the seal as well",
			{ ...cert, ...promoted, acl: null, sealCert: { ...cert.sealCert, aclDigest: promoted.aclDigest } },
			"guild-seal-invalid:seal-signature-invalid:invalid-quorum-signature",
		],
		["another guild's objectId", { ...cert, guildObjectId: otherGuild }, "guild-object-id-mismatch"],
		[
			"another guild's seal",
			{ ...cert, sealCert: seal({ aclDigest: cert.aclDigest, epoch: 1, objectId: otherGuild }) },
			"guild-seal-invalid:seal-object-id-mismatch",
		],
		[
			"another guild's ACL under a valid seal",
			{
				...cert,
				aclDigest: otherAcl.aclDigest,
				exactCanonicalAclBytes: otherAcl.exactCanonicalAclBytes,
				sealCert: seal({ aclDigest: otherAcl.aclDigest, epoch: 1 }),
			},
			"guild-acl-invalid:snapshot-mismatch",
		],
		[
			"an ACL for a different epoch than its seal",
			{
				...cert,
				aclDigest: epochZeroAcl.aclDigest,
				exactCanonicalAclBytes: epochZeroAcl.exactCanonicalAclBytes,
				sealCert: seal({ aclDigest: epochZeroAcl.aclDigest, epoch: 1 }),
			},
			"guild-acl-invalid:snapshot-mismatch",
		],
		["a relabelled guild epoch", { ...cert, guildEpoch: 2 }, "guild-seal-epoch-mismatch"],
		[
			"a creator signature by another key",
			{ ...cert, sealCert: signSeal(cert.sealCert, [{ ...outsider, signerId: creator.signerId }]) },
			"guild-seal-invalid:seal-signature-invalid:invalid-quorum-signature",
		],
		[
			"an unknown signer",
			{ ...cert, sealCert: signSeal(cert.sealCert, [outsider]) },
			"guild-seal-invalid:seal-signature-invalid:unknown-quorum-signer",
		],
		[
			"no signatures",
			{ ...cert, sealCert: { ...cert.sealCert, signatures: [] } },
			"guild-seal-invalid:seal-signature-invalid:insufficient-quorum-signatures",
		],
		["a wrong kind", { ...cert, kind: "ts-drp-transfer-cert" }, "invalid-guild-state-cert-header"],
		["a wrong version", { ...cert, version: 2 }, "invalid-guild-state-cert-header"],
		["a malformed digest", { ...cert, aclDigest: cert.aclDigest.toUpperCase() }, "invalid-guild-acl-digest"],
		["a negative epoch", { ...cert, guildEpoch: -1 }, "invalid-guild-epoch"],
		["a missing seal", { ...cert, sealCert: null }, "guild-seal-invalid:invalid-seal-cert-header"],
		[
			"a null seal signature",
			{ ...cert, sealCert: { ...cert.sealCert, signatures: [null] } },
			"guild-seal-invalid:seal-signature-invalid:invalid-signature-entry",
		],
		["null", null, "malformed-guild-state-cert"],
	];

	it.each(cases)("refuses %s", (_name, tampered, reason) => {
		const state = channel(certFor(aclAt(0)));
		expect(verifyGuildStateCert(tampered as GuildStateCert, pin)).toEqual(refused(reason));
		expect(advanceChannelGuildCert(state, tampered as GuildStateCert)).toEqual(refused(reason));
		expect(verifyGuildStateCert(cert, pin).ok).toBe(true);
	});

	it("is unaffected by changes to the caller's bytes after verification", () => {
		const mutable = { ...cert, exactCanonicalAclBytes: Uint8Array.from(cert.exactCanonicalAclBytes) };
		const result = verified(mutable);
		mutable.exactCanonicalAclBytes.fill(0);
		expect(result.cert.exactCanonicalAclBytes).toEqual(cert.exactCanonicalAclBytes);
		expect(isAuthorAuthorizedInGuild(result, alice.author, ["writer"])).toBe(true);
	});

	describe("under a 2-of-3 BFT guild authority", () => {
		const toCouncil = handoff(0, 1, creatorAuthority, twoOfThree, [creator]);
		const bftCert = certFor(aclAt(1), {
			authority: twoOfThree,
			authorityEpoch: 1,
			handoffs: [toCouncil],
			signers: [c1, c3],
		});
		const quorumCases: readonly (readonly [name: string, signers: readonly Key[], reason: string])[] = [
			["one of three signatures", [c1], "insufficient-quorum-signatures"],
			["the same signer twice", [c1, c1], "duplicate-quorum-signer"],
			["an unknown signer", [c1, c4], "unknown-quorum-signer"],
			["a known signer ID with another key", [c1, { ...c4, signerId: c2.signerId }], "invalid-quorum-signature"],
			["the superseded creator", [creator, c1], "unknown-quorum-signer"],
		];

		it("accepts a quorum", () => {
			expect(verified(bftCert).verifiedAuthority).toMatchObject({ authorityEpoch: 1, handoffCount: 1 });
		});

		it.each(quorumCases)("refuses %s", (_name, signers, reason) => {
			const forged = { ...bftCert, sealCert: signSeal(bftCert.sealCert, signers) };
			expect(verifyGuildStateCert(forged, pin)).toEqual(refused(`guild-seal-invalid:seal-signature-invalid:${reason}`));
		});
	});
});

describe("Track S S1: authority handoffs", () => {
	const toCouncil = handoff(0, 30, creatorAuthority, twoOfThree, [creator]);
	const toWiderCouncil = handoff(30, 70, twoOfThree, threeOfFour, [c1, c2]);
	const handoffs = [toCouncil, toWiderCouncil];

	function sealingAt(epoch: number): Required<CertInput> {
		if (epoch < 30) return { authority: creatorAuthority, authorityEpoch: 0, handoffs: [], signers: [creator] };
		return epoch < 70
			? { authority: twoOfThree, authorityEpoch: 30, handoffs: [toCouncil], signers: [c2, c3] }
			: { authority: threeOfFour, authorityEpoch: 70, handoffs, signers: [c1, c2, c4] };
	}

	function certAtEpoch(acl: LatchedAclSnapshot): GuildStateCert {
		return certFor(acl, sealingAt(acl.epoch));
	}

	// A seal the superseded creator really signed, claiming it still governs the epoch.
	function creatorCertAt(acl: LatchedAclSnapshot, links: readonly AuthorityHandoffLink[]): GuildStateCert {
		return {
			...certFor(acl),
			authorityChain: { handoffs: links, pin },
		};
	}

	it("verifies epoch 100 from the pin by walking two handoffs", { timeout: 60_000 }, () => {
		// The guild seals all 100 data epochs. The channel looks on both sides of each handoff and of the revocation.
		const observed = new Set([0, 29, 30, 49, 50, 69, 70, 100]);
		const seals: EpochSealCert[] = [];
		let acl = aclAt(0);
		let state = channel();
		for (let epoch = 0; epoch <= 100; epoch++) {
			if (epoch > 0) acl = nextAcl(acl, epoch === 50 ? [revokeWriter(alice)] : []);
			const { handoffs: links, ...sealing } = sealingAt(epoch);
			const { aclDigest } = encodeCanonicalGuildAclSnapshot(acl);
			const sealCert = seal({ ...sealing, aclDigest, epoch });
			seals.push(sealCert);
			if (!observed.has(epoch)) continue;
			const authorityChain = { handoffs: links, pin };
			const cert = mintGuildStateCert({ acl, authorityChain, guildEpoch: epoch, guildObjectId: GUILD_ID, sealCert });
			state = accept(advanceChannelGuildCert(state, cert));
			expect(admitChannelOperation(state, alice.author, post("m")).ok).toBe(epoch < 50);
			expect(admitChannelOperation(state, bob.author, post("m")).ok).toBe(true);
		}
		expect(seals).toHaveLength(101);
		const cert100 = certAtEpoch(acl);
		expect(cert100.authorityChain.handoffs).toHaveLength(2);
		expect(verified(cert100).verifiedAuthority).toMatchObject({
			authorityDigest: authoritySetDigest(threeOfFour),
			authorityEpoch: 70,
			handoffCount: 2,
		});
		expect(state.latestGuildEpoch).toBe(100);
		expect(state.guildHandoffs.map(({ effectiveEpoch }) => effectiveEpoch)).toEqual([30, 70]);
		// A channel that has seen nothing since creation needs only this one certificate.
		expect(accept(advanceChannelGuildCert(channel(), cert100))).toEqual(state);
	});

	it("rejects the superseded creator key from the handoff epoch on", () => {
		for (const epoch of [30, 100]) {
			expect(verifyGuildStateCert(creatorCertAt(aclAt(epoch), handoffs), pin)).toEqual(
				refused("guild-seal-invalid:seal-authority-epoch-mismatch")
			);
			const claimed = creatorCertAt(aclAt(epoch), handoffs);
			const sealCert = signSeal(
				{
					...claimed.sealCert,
					authorityDigest: authoritySetDigest(epoch === 30 ? twoOfThree : threeOfFour),
					authorityEpoch: epoch === 30 ? 30 : 70,
				},
				[creator]
			);
			expect(verifyGuildStateCert({ ...claimed, sealCert }, pin).ok).toBe(false);
		}
		expect(verifyGuildStateCert(creatorCertAt(aclAt(29), handoffs), pin).ok).toBe(true);
	});

	it("rejects a superseded creator that hides the handoff the channel observed", () => {
		const state = accept(advanceChannelGuildCert(channel(), certAtEpoch(aclAt(40))));
		const hidden = creatorCertAt(aclAt(100), []);
		expect(advanceChannelGuildCert(state, hidden)).toEqual(refused("guild-authority-superseded"));
		// Nothing in the certificate reveals the omission, so memory of the handoff is what stops it.
		expect(verifyGuildStateCert(hidden, pin).ok).toBe(true);
		expect(verifyGuildStateCert(hidden, pin, { observedHandoffs: state.guildHandoffs })).toEqual(
			refused("guild-authority-superseded")
		);
	});

	it("rejects a second handoff history from the superseded creator", () => {
		const state = accept(advanceChannelGuildCert(channel(), certAtEpoch(aclAt(40))));
		const usurper = bft(1, [outsider]);
		const forked = certFor(aclAt(100), {
			authority: usurper,
			authorityEpoch: 30,
			handoffs: [handoff(0, 30, creatorAuthority, usurper, [creator])],
			signers: [outsider],
		});
		expect(advanceChannelGuildCert(state, forked)).toEqual(refused("guild-authority-chain-fork"));
	});

	it("accepts a chain that omits a handoff not yet in effect", () => {
		const announced = accept(advanceChannelGuildCert(channel(), certFor(aclAt(10), { handoffs: [toCouncil] })));
		const next = accept(advanceChannelGuildCert(announced, certFor(aclAt(11))));
		expect(next.guildHandoffs).toHaveLength(1);
		expect(advanceChannelGuildCert(next, certFor(aclAt(30)))).toEqual(refused("guild-authority-superseded"));
	});

	it("rejects a handoff the governing authority did not sign", () => {
		const forged = { ...toCouncil, signatures: handoff(0, 31, creatorAuthority, twoOfThree, [creator]).signatures };
		const cert = { ...certAtEpoch(aclAt(40)), authorityChain: { handoffs: [forged], pin } };
		expect(verifyGuildStateCert(cert, pin)).toEqual(
			refused("guild-seal-invalid:authority-chain-invalid:handoff-signature-invalid:invalid-quorum-signature")
		);
	});
});

describe("Track S S1: channel blueprint adapter", () => {
	const acl0 = aclAt(0);
	const cert0 = certFor(acl0);
	const cert1 = certFor(nextAcl(acl0, [revokeWriter(alice)]));
	const adapter = createDelegatedChannelBlueprintAdapter({ channelObjectId: CHANNEL_ID, guildTrustPin: pin });
	const steps: readonly (readonly [author: Key, operation: DelegatedChannelOperation])[] = [
		[alice, post("early")],
		[bob, { action: "update-guild-cert", cert: cert0 }],
		[alice, post("a1")],
		[alice, post("a1")],
		[bob, post("a1")],
		[bob, { action: "update-guild-cert", cert: cert1 }],
		[alice, post("a2")],
		[alice, { action: "update-guild-cert", cert: cert0 }],
		[bob, { action: "set-topic", topic: "" }],
	];

	function run(roundTrip: boolean): { outputs: unknown[]; state: DelegatedChannelState } {
		const outputs: unknown[] = [];
		let state = adapter.initialState;
		for (const [author, operation] of steps) {
			const input = { executionContext: { author: author.author }, operation, state };
			const result = adapter.reducers[operation.action](
				roundTrip ? (deepCloneCanonical(input) as typeof input) : input
			);
			outputs.push(result.output);
			state = result.state;
		}
		return { outputs, state };
	}

	it("reduces deterministically, including across canonical state round trips", () => {
		const direct = run(false);
		expect(direct.outputs).toEqual([
			{ accepted: false, reason: "guild-state-cert-not-observed" },
			{ accepted: true, guildEpoch: 0 },
			{ accepted: true, guildEpoch: 0 },
			{ accepted: false, reason: "duplicate-message-id" },
			{ accepted: true, guildEpoch: 0 },
			{ accepted: true, guildEpoch: 1 },
			{ accepted: false, reason: "author-revoked-or-unauthorized" },
			{ accepted: false, reason: "stale-guild-epoch" },
			{ accepted: true, guildEpoch: 1 },
		]);
		const cloned = run(true);
		expect(cloned.outputs).toEqual(direct.outputs);
		expect(encodeCanonical(cloned.state)).toEqual(encodeCanonical(direct.state));
	});

	const reduce = (
		operation: unknown,
		author: string | undefined,
		state: DelegatedChannelState,
		action: DelegatedChannelOperation["action"] = "post-message"
	): unknown => {
		const result = adapter.reducers[action]({
			operation,
			state,
			...(author === undefined ? {} : { executionContext: { author } }),
		});
		expect(result.state).toBe(state);
		return result.output;
	};
	const ready = accept(advanceChannelGuildCert(adapter.initialState, cert0));
	const rejected = (reason: string): Readonly<{ accepted: false; reason: string }> => ({ accepted: false, reason });

	it("takes the author only from the execution context", () => {
		const claimed = { ...post("m1"), author: alice.author };
		expect(reduce(claimed, undefined, ready)).toEqual(rejected("author-not-authenticated"));
		expect(reduce(claimed, outsider.author, ready)).toEqual(rejected("author-revoked-or-unauthorized"));
	});

	it("refuses malformed operations without changing state", () => {
		for (const operation of [post("bad id"), post("m1", ""), post("m1", "\ud800"), post("m1", "\ufeffx")]) {
			expect(reduce(operation, alice.author, ready)).toEqual(rejected("malformed-channel-operation"));
		}
		expect(reduce(null, alice.author, ready)).toEqual(rejected("malformed-channel-operation"));
		expect(reduce({ action: "delete-channel" }, alice.author, ready)).toEqual(rejected("unknown-channel-operation"));
	});

	it("refuses a state that swaps the pinned guild or its ACL", () => {
		const otherPin = createObjectTrustPin({
			genesisAuthority: { ...creatorAuthority, signers: [{ id: "creator", publicKey: outsider.publicKey }] },
			objectId: GUILD_ID,
		});
		const swappedPin = { ...ready, config: { ...ready.config, guildTrustPin: otherPin } };
		expect(reduce(post("m1"), alice.author, swappedPin)).toEqual(rejected("channel-config-mismatch"));
		const edited = aclAt(0, {
			members: acl0.members.map((member) =>
				member.author === referee.author ? { ...member, groups: ["writer"] } : member
			),
		});
		expect(reduce(post("m1"), referee.author, { ...ready, guildAcl: edited })).toEqual(
			rejected("guild-acl-state-invalid")
		);
		expect(reduce(post("m1"), alice.author, { ...ready, latestGuildEpoch: 1 })).toEqual(
			rejected("guild-acl-state-invalid")
		);
	});
});

describe("Track S S1: restored channel checkpoints", () => {
	const acl0 = aclAt(0);
	const acl1 = nextAcl(acl0, [revokeWriter(alice)]);
	const cert0 = certFor(acl0);
	const cert1 = certFor(acl1);
	const adapter = createDelegatedChannelBlueprintAdapter({ channelObjectId: CHANNEL_ID, guildTrustPin: pin });
	const revoked = accept(advanceChannelGuildCert(accept(advanceChannelGuildCert(adapter.initialState, cert0)), cert1));
	const restore = (state: DelegatedChannelState, change: Partial<DelegatedChannelState> = {}): DelegatedChannelState =>
		deepCloneCanonical({ ...state, ...change }) as DelegatedChannelState;

	// Every entry point must refuse the state, whatever the operation, and hand back the state it was given.
	function expectRefused(state: DelegatedChannelState, reason: string): void {
		expect(hydrateDelegatedChannelState(state)).toEqual(refused(reason));
		expect(advanceChannelGuildCert(state, cert1)).toEqual(refused(reason));
		const operations: readonly DelegatedChannelOperation[] = [
			post("m1"),
			{ action: "set-topic", topic: "x" },
			{ action: "update-guild-cert", cert: cert1 },
		];
		for (const operation of operations) {
			for (const author of [alice, creator]) {
				expect(admitChannelOperation(state, author.author, operation)).toEqual(refused(reason));
				expect(applyChannelOperation(state, author.author, operation)).toEqual(refused(reason));
				const executionContext = { author: author.author };
				const reduced = adapter.reducers[operation.action]({ executionContext, operation, state });
				expect(reduced.output).toEqual({ accepted: false, reason });
				expect(reduced.state).toBe(state);
			}
		}
	}

	// The revoked member writes itself back into the ACL and recomputes the digest stored next to it.
	const unrevoked = encodeCanonicalGuildAclSnapshot(nextAcl(acl0));
	const substituted = { guildAcl: unrevoked.acl, guildAclDigest: unrevoked.aclDigest };

	it("refuses a checkpoint whose guild ACL and digest were both replaced", () => {
		expect(unrevoked.acl.epoch).toBe(revoked.latestGuildEpoch);
		expect(applyChannelOperation(revoked, alice.author, post("m1"))).toEqual(REVOKED);
		expectRefused(restore(revoked, substituted), "guild-acl-state-invalid");
		// Not only after a codec round trip: a spread copy of a verified state is not a verified state.
		expectRefused({ ...revoked, ...substituted }, "guild-acl-state-invalid");
	});

	it("refuses a replaced ACL that brings a certificate the guild did not seal", () => {
		const { aclDigest, exactCanonicalAclBytes } = unrevoked;
		const relabelled = {
			...cert1,
			aclDigest,
			exactCanonicalAclBytes,
			sealCert: { ...cert1.sealCert, aclDigest },
		};
		const seal = "guild-cert-state-invalid:guild-seal-invalid:seal-signature-invalid";
		expectRefused(
			restore(revoked, { ...substituted, latestGuildCert: relabelled }),
			`${seal}:invalid-quorum-signature`
		);
		const selfSigned = { ...relabelled, sealCert: signSeal(relabelled.sealCert, [alice]) };
		expectRefused(restore(revoked, { ...substituted, latestGuildCert: selfSigned }), `${seal}:unknown-quorum-signer`);
	});

	it("refuses a checkpoint without the certificate, or with one for another epoch", () => {
		expectRefused(restore(revoked, { ...substituted, latestGuildCert: null }), "guild-acl-state-invalid");
		const { latestGuildCert: _dropped, ...withoutCert } = restore(revoked, substituted);
		expectRefused(withoutCert as DelegatedChannelState, "guild-acl-state-invalid");
		expectRefused(restore(revoked, { latestGuildCert: cert0 }), "guild-acl-state-invalid");
		expectRefused(restore(revoked, { latestGuildEpoch: 0 }), "guild-acl-state-invalid");
		expectRefused(restore(adapter.initialState, { latestGuildEpoch: 1 }), "guild-acl-state-invalid");
		expectRefused(restore(adapter.initialState, substituted), "guild-acl-state-invalid");
		expect(hydrateDelegatedChannelState(null as unknown as DelegatedChannelState)).toEqual(
			refused("malformed-channel-state")
		);
		expect(hydrateDelegatedChannelState(restore(revoked, { version: 2 as 1 }))).toEqual(
			refused("invalid-channel-state-header")
		);
	});

	it("accepts a genuine checkpoint and continues from it", () => {
		for (const state of [adapter.initialState, revoked]) {
			const hydrated = accept(hydrateDelegatedChannelState(restore(state)));
			expect(encodeCanonical(hydrated)).toEqual(encodeCanonical(state));
			expect(accept(hydrateDelegatedChannelState(hydrated))).toBe(hydrated);
		}
		const restored = restore(revoked);
		expect(revoked.latestGuildCert).toEqual(cert1);
		expect(applyChannelOperation(restored, alice.author, post("m1"))).toEqual(REVOKED);
		expect(accept(applyChannelOperation(restored, bob.author, post("m1"))).messages).toHaveLength(1);
		expect(advanceChannelGuildCert(restored, cert0)).toEqual(refused("stale-guild-epoch"));
		// The verified state is detached: editing the checkpoint afterwards changes nothing.
		const hydrated = accept(hydrateDelegatedChannelState(restored));
		(restored as { guildAcl: LatchedAclSnapshot }).guildAcl = unrevoked.acl;
		expect(applyChannelOperation(hydrated, alice.author, post("m2"))).toEqual(REVOKED);
	});

	it("proves the handoffs a checkpoint remembers, even those the latest certificate omitted", () => {
		const toCouncil = handoff(0, 30, creatorAuthority, twoOfThree, [creator]);
		const announced = accept(advanceChannelGuildCert(channel(), certFor(aclAt(10), { handoffs: [toCouncil] })));
		const next = accept(advanceChannelGuildCert(announced, certFor(aclAt(11))));
		expect(next.latestGuildCert?.authorityChain.handoffs).toEqual([toCouncil]);
		// The creator hides its replacement from the checkpoint to keep signing after epoch 30.
		expect(hydrateDelegatedChannelState(restore(next, { guildHandoffs: [] }))).toEqual(
			refused("guild-acl-state-invalid")
		);
		expect(advanceChannelGuildCert(restore(next), certFor(aclAt(30)))).toEqual(refused("guild-authority-superseded"));
	});
});
