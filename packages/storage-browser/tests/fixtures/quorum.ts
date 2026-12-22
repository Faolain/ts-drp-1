import { encodeCanonical, hashDomain } from "@ts-drp/canonical";
import { type CertifiedAnchorTrust, installCertifiedAnchorTrustRoot } from "@ts-drp/protocol-v3";
import { openSealAuthority, prepareSealVote, type SealAuthority, verifySealQC } from "@ts-drp/protocol-v3/seal";
import { createSealVoter, type SealVoterHandle } from "@ts-drp/seal";

import law from "../../../../tests/fixtures/phase-5d-v3/pacemaker-law-contract.json" with { type: "json" };
import { requestResult, transactionComplete } from "../../src/internal/seal-vote-store.js";
import { openBrowserQuorumVoter } from "../../src/seal-signing.js";

export const policy = {
	custodyMode: "fate-shared-webcrypto",
	correlatedEvictionTrustLabel: "Accept correlated eviction stall",
} as const;
/**
 * Encodes bytes for canonical roster and QC entries.
 * @param b - Raw bytes.
 * @returns Lowercase hexadecimal.
 */
export const hex = (b: Uint8Array): string => Array.from(b, (v) => v.toString(16).padStart(2, "0")).join("");
/**
 * Evicts all native signing state.
 * @param name - Database name.
 * @returns Native deletion completion.
 */
export async function removeDatabase(name: string): Promise<void> {
	await requestResult(indexedDB.deleteDatabase(name));
}
/**
 * Creates a voter with independent storage.
 * @returns One enrolled browser member.
 */
export async function member(): Promise<Member> {
	const databaseName = crypto.randomUUID();
	const config = await openBrowserQuorumVoter({ databaseName, policy });
	return { databaseName, config };
}
interface Member {
	signGenesis?(digest: Uint8Array): Uint8Array;
	databaseName: string;
	config: Awaited<ReturnType<typeof openBrowserQuorumVoter>>;
}
type SignerSet = { publicKey: string; signerId: string }[];
type Voters = { authority: SealAuthority; voter: SealVoterHandle }[];
interface Roster {
	voters: Voters;
	trust: CertifiedAnchorTrust;
	signerSet: SignerSet;
	cut(reason: string, next?: SignerSet): Uint8Array;
	certify(eligible: Voters, cut: Uint8Array, phase: "prepare" | "commit", round?: number): Promise<false | Uint8Array>;
}
/**
 * Simulates partial data loss.
 * @param name - Database name.
 * @param store - Table being changed.
 * @param run - Native mutation.
 * @returns Transaction completion.
 */
export async function mutate(name: string, store: string, run: (store: IDBObjectStore) => void): Promise<void> {
	const db = await requestResult(indexedDB.open(name));
	try {
		const tx = db.transaction(store, "readwrite");
		const done = transactionComplete(tx);
		run(tx.objectStore(store));
		await done;
	} finally {
		db.close();
	}
}
/**
 * Requires a successful protocol result.
 * @param result - Discriminated result.
 * @returns Success arm.
 */
export const unwrap = <T extends { ok: true } | { ok: false; reason: string }>(result: T): Extract<T, { ok: true }> => {
	if (!result.ok) throw new Error(result.reason);
	return result as Extract<T, { ok: true }>;
};

// The test harness acts as genesis issuer only. Read the actual structured-cloned
// keys for the genesis certificate, never for votes.
/**
 * Certifies a test genesis with the enrolled keys.
 * @param members - Original browser cohort.
 * @returns Voters under the certified trust root.
 */
export async function roster(members: Member[]): Promise<Roster> {
	const quorum = members.length - 1;
	const signerSet = members.map(({ config }, i) => ({
		publicKey: hex(config.signerPublicKey),
		signerId: String.fromCharCode(65 + i),
	}));
	const profile = {
		cryptoSuiteId: "ed25519-seal-v3",
		profileId: quorum === 3 ? "attested-bft-v1" : "delegated-trusted-v1",
		quorum,
		signers: signerSet,
	};
	const objectId = law.vectors.crypto.objectId;
	const exactCanonicalProfileBytes = encodeCanonical(profile);
	const exactCanonicalSignerSetBytes = encodeCanonical(signerSet);
	const anchor = {
		aclDigest: "2".repeat(64),
		archiveIndexRoot: "3".repeat(64),
		blueprintDigest: "4".repeat(64),
		cryptoSuiteId: "ed25519-sha256-v3",
		cutDigest: "0".repeat(64),
		epoch: 0,
		historyRoot: "5".repeat(64),
		historySize: 0,
		kind: "drp-epoch-anchor",
		objectId,
		parametersDigest: hex(hashDomain("ts-drp/parameters/v3", encodeCanonical(law.vectors.crypto.cutValue.parameters))),
		previousAnchor: "0".repeat(64),
		profileDigest: hex(hashDomain("ts-drp/profile/v3", exactCanonicalProfileBytes)),
		protocolMajor: 3,
		signerSetDigest: hex(hashDomain("ts-drp/signer-set/v3", exactCanonicalSignerSetBytes)),
		stateDigest: "7".repeat(64),
	};
	const exactCanonicalGenesisAnchorPreimageBytes = encodeCanonical(anchor);
	const digest = hashDomain("ts-drp/epoch-anchor/v3", exactCanonicalGenesisAnchorPreimageBytes);
	const previousAnchor = hex(digest);
	const signatures = await Promise.all(
		members.map(async ({ databaseName, signGenesis }, i) => {
			if (signGenesis) return { ...signerSet[i], signature: signGenesis(digest) };
			const db = await requestResult(indexedDB.open(databaseName));
			try {
				const { privateKey } = (await requestResult(
					db.transaction("storageMeta").objectStore("storageMeta").get("browser-voter:v1")
				)) as { privateKey: CryptoKey };
				if (privateKey.extractable) throw new Error("extractable");
				const signature = new Uint8Array(await crypto.subtle.sign("Ed25519", privateKey, Uint8Array.from(digest)));
				return { ...signerSet[i], signature };
			} finally {
				db.close();
			}
		})
	);
	const certificate = {
		genesisAnchorDigest: previousAnchor,
		kind: "drp-certified-genesis-certificate",
		profileDigest: anchor.profileDigest,
		signatures,
		signerSetDigest: anchor.signerSetDigest,
		version: 1,
	};
	const { trust } = unwrap(
		installCertifiedAnchorTrustRoot({
			exactCanonicalCertifiedGenesisCertificateBytes: encodeCanonical(certificate),
			exactCanonicalGenesisAnchorPreimageBytes,
			exactCanonicalProfileBytes,
			exactCanonicalSignerSetBytes,
			pinnedGenesisAnchorDigest: previousAnchor,
		})
	);
	return activeRoster(members, trust, previousAnchor, signerSet);
}
/**
 * Opens voters for a certified epoch.
 * @param members - Active browser cohort.
 * @param trust - Certified epoch.
 * @param previousAnchor - Digest for the current epoch.
 * @param signerSet - Canonical roster.
 * @returns Voters and QC builder.
 */
export async function activeRoster(
	members: Member[],
	trust: CertifiedAnchorTrust,
	previousAnchor: string,
	signerSet: SignerSet
): Promise<Roster> {
	const { quorum, currentEpoch: epoch } = trust;
	const objectId = law.vectors.crypto.objectId;
	const voters = await Promise.all(
		members.map(async ({ config }) => {
			const { authority } = unwrap(openSealAuthority({ trust, signerPublicKey: config.signerPublicKey }));
			const { store, signer, expectedStorageIncarnation } = config;
			const { voter } = unwrap(await createSealVoter({ authority, signer, store, expectedStorageIncarnation }));
			return { authority, voter };
		})
	);
	const cut = (closeReason: string, nextSignerSet = signerSet): Uint8Array =>
		encodeCanonical({
			...law.vectors.crypto.cutValue,
			nextSignerSet,
			objectId,
			previousAnchor,
			closeReason,
			epoch,
			previousHistoryRoot: "5".repeat(64),
			previousHistorySize: 0,
			previousCutDigest: "0".repeat(64),
			blueprintDigest: "4".repeat(64),
			historySize: law.vectors.crypto.cutValue.closeSetCount,
		});
	async function certify(
		eligible: typeof voters,
		exactCanonicalCutValueBytes: Uint8Array,
		phase: "prepare" | "commit",
		round = 0
	): Promise<false | Uint8Array> {
		const votes = [];
		let proposalDigest = "",
			proposalHash = "";
		for (const { authority, voter } of eligible) {
			const input = { phase, round, exactCanonicalCutValueBytes };
			const result = await voter.vote({ ...input, expectedRevision: voter.status().revision });
			if (!result.ok) continue;
			const prepared = unwrap(prepareSealVote({ ...input, authority }));
			proposalDigest = prepared.valueDigest;
			proposalHash = prepared.proposalHash;
			votes.push({
				signature: hex(result.stored.signature),
				signerId: prepared.signerId,
				voteDigest: hex(prepared.registeredDigest),
			});
		}
		if (votes.length < quorum) return false;
		const exactCanonicalQcBytes = encodeCanonical({
			epoch,
			kind: "drp-seal-qc",
			objectId,
			phase,
			proposalDigest,
			proposalHash,
			round,
			votes: votes.slice(0, quorum),
		});
		for (const { authority, voter } of eligible) {
			unwrap(verifySealQC({ authority, exactCanonicalQcBytes }));
			unwrap((await voter.persistQc({ exactCanonicalQcBytes })) as { ok: true } | { ok: false; reason: string });
		}
		return exactCanonicalQcBytes;
	}
	return { voters, trust, cut, certify, signerSet };
}

/**
 * Exercises the same eviction sequence in Chromium and fake IndexedDB.
 * @returns Outcomes for the original and replacement keys.
 */
export async function evictionScenario(): Promise<{ refused: boolean; authorized: boolean; signed: boolean }> {
	const members = await Promise.all([member(), member(), member()]);
	const { voters, trust, cut } = await roster(members);
	const first = members[0];
	const original = voters[0];
	if (!first || !original) throw new Error("missing voter");
	const input = { phase: "prepare" as const, round: 0, expectedRevision: 0 };
	unwrap(await original.voter.vote({ ...input, exactCanonicalCutValueBytes: cut("X") }));
	await Promise.all(members.map((m) => m.config.close()));
	const { databaseName, config } = first;
	const resumed = await openBrowserQuorumVoter({
		databaseName,
		policy: { ...policy, expectedPublicKey: config.signerPublicKey },
	});
	await resumed.close();
	await removeDatabase(databaseName);
	const refused = await openBrowserQuorumVoter({
		databaseName,
		policy: { ...policy, expectedPublicKey: config.signerPublicKey },
	}).then(
		() => false,
		(e: Error) => e.message === "STORAGE_LOSS"
	);
	const fresh = await openBrowserQuorumVoter({ databaseName, policy });
	const probe = openSealAuthority({ trust, signerPublicKey: fresh.signerPublicKey });
	const { signer, store, expectedStorageIncarnation } = fresh;
	const stale = await createSealVoter({ authority: original.authority, signer, store, expectedStorageIncarnation });
	if (stale.ok || stale.reason !== "STORAGE_LOSS") throw new Error("stale enrollment accepted");
	await fresh.close();
	return { refused, authorized: probe.ok, signed: stale.ok };
}
