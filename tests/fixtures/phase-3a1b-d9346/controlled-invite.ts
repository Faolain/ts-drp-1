import { ed25519 } from "@noble/curves/ed25519.js";
import { encodeCanonical, hashDomain } from "@ts-drp/canonical";

import type { V3RoomCreatorInviteMaterial, V3RoomHeadAuthority } from "../../../examples/v3-room/src/index.js";

// Genuine genesis authentication for the controlled room and rebase planes.
export function controlledCreatorInvite(anchor: string): V3RoomCreatorInviteMaterial {
	const objectId = `creator:${"d".repeat(32)}`;
	const creator = "79b5562e8fe654f94078b112e8a98ba7901f853ae695bed7e0e3910bad049664";
	const digest = (domain: string, bytes: Uint8Array): string =>
		Array.from(hashDomain(domain, bytes), (byte) => byte.toString(16).padStart(2, "0")).join("");
	const signerSet = [{ publicKey: creator, signerId: "creator" }];
	const exactCanonicalSignerSetBytes = encodeCanonical(signerSet);
	const exactCanonicalProfileBytes = encodeCanonical({
		cryptoSuiteId: "ed25519-sha256-v3",
		profileId: "creator-trusted-v1",
		quorum: 1,
		signers: signerSet,
	});
	const exactCanonicalLatchedAclBytes = encodeCanonical({
		epoch: 0,
		kind: "drp-v3-latched-acl",
		members: [{ author: creator, finalityKey: creator, groups: ["admin", "finality", "writer"] }],
		objectId,
		permissionless: false,
		version: 1,
	});
	const exactCanonicalParametersCarrierBytes = encodeCanonical({
		maxEpochVertices: 8192,
		maxEpochBytes: 8_388_608,
		maxDependencies: 16,
		snapshotChunkBytes: 131_072,
		maxSnapshotBytes: 268_435_456,
		maxPendingEntries: 4096,
		maxPendingBytes: 16_777_216,
	});
	const emptyRoot = "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855";
	const exactCanonicalGenesisAnchorPreimageBytes = encodeCanonical({
		aclDigest: digest("ts-drp/latched-acl/v3", exactCanonicalLatchedAclBytes),
		archiveIndexRoot: emptyRoot,
		blueprintDigest: "b".repeat(64),
		cryptoSuiteId: "ed25519-sha256-v3",
		cutDigest: "0".repeat(64),
		epoch: 0,
		historyRoot: emptyRoot,
		historySize: 0,
		kind: "drp-epoch-anchor",
		objectId,
		parametersDigest: digest("ts-drp/parameters/v3", exactCanonicalParametersCarrierBytes),
		previousAnchor: "0".repeat(64),
		profileDigest: digest("ts-drp/profile/v3", exactCanonicalProfileBytes),
		protocolMajor: 3,
		signerSetDigest: digest("ts-drp/signer-set/v3", exactCanonicalSignerSetBytes),
		stateDigest: digest("ts-drp/state/v3", encodeCanonical({ anchor })),
	});
	return Object.freeze({
		detachedGenesisSignature: ed25519.sign(
			hashDomain("ts-drp/epoch-anchor/v3", exactCanonicalGenesisAnchorPreimageBytes),
			Uint8Array.from({ length: 32 }, (_, i) => i + 1)
		),
		exactCanonicalGenesisAnchorPreimageBytes,
		exactCanonicalLatchedAclBytes,
		exactCanonicalParametersCarrierBytes,
		exactCanonicalProfileBytes,
		exactCanonicalSignerSetBytes,
		pinnedGenesisAnchorDigest: digest("ts-drp/epoch-anchor/v3", exactCanonicalGenesisAnchorPreimageBytes),
	});
}

export function controlledRoomHead(creatorInvite: V3RoomCreatorInviteMaterial): V3RoomHeadAuthority {
	const objectId = `creator:${"d".repeat(32)}`;
	const state = (): { pending: null; stable: { currentAnchorDigest: string; epoch: number; objectId: string } } => ({
		pending: null,
		stable: { currentAnchorDigest: creatorInvite.pinnedGenesisAnchorDigest, epoch: 0, objectId },
	});
	const roomHeadAuthority = Object.freeze<V3RoomHeadAuthority>({
		initialization: Object.freeze({ kind: "reopen" }),
		begin: async () => Promise.resolve({ ok: false, reason: "conflict" }),
		commit: async () => Promise.resolve({ ok: false, reason: "conflict" }),
		create: async () => Promise.resolve({ ok: true, state: state() }),
		migrate: async () => Promise.resolve({ ok: true, state: state() }),
		read: async () => Promise.resolve({ ok: true, state: state() }),
	});
	return roomHeadAuthority;
}
