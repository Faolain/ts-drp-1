import "fake-indexeddb/auto";
import { encodeCanonical } from "@ts-drp/canonical";
import { createRecoverableFinalitySigner } from "@ts-drp/keychain/finality";
import { installCertifiedAnchorTrustRoot } from "@ts-drp/protocol-v3";
import { openSealAuthority, verifySealVoteCarrier } from "@ts-drp/protocol-v3/seal";
import { createSealVoter, type SealVoterHandle } from "@ts-drp/seal";
import { mintSealStorePort, resolveSealStorePort } from "@ts-drp/seal/internal/storage-port";
import { expect, it } from "vitest";

import { installInput, makeCertifiedGenesis } from "../../../tests/fixtures/phase-3b-v3/certified-genesis-contract.js";
import { CUT_VALUE, OBJECT_ID } from "../../../tests/fixtures/phase-5-v3/seal-contract.js";
import { type ExternalVoteWitness, openBrowserQuorumVoter, openBrowserSealVoteStore } from "../src/seal-signing.js";
import { evictionScenario, member, mutate, policy, removeDatabase, roster, unwrap } from "./fixtures/quorum.js";

const prepare = { phase: "prepare" as const, round: 0, expectedRevision: 0 };
async function recover(
	databaseName: string,
	mode: "legacy" | "raw" | ExternalVoteWitness,
	target: string
): ReturnType<SealVoterHandle["vote"]> {
	const genesis = makeCertifiedGenesis({ objectId: OBJECT_ID });
	const first = genesis.signers[0];
	if (!first) throw new Error("missing signer");
	const { signer, publicKey } = await createRecoverableFinalitySigner({ seed: first.privateKey });
	const { trust } = unwrap(installCertifiedAnchorTrustRoot(installInput(genesis)));
	const { authority } = unwrap(openSealAuthority({ trust, signerPublicKey: publicKey }));
	const opened =
		typeof mode === "string"
			? await openBrowserSealVoteStore({ databaseName })
			: await openBrowserQuorumVoter({
					databaseName,
					policy: { custodyMode: "external-witness", signer, signerPublicKey: publicKey, witness: mode },
				});
	try {
		let store = opened.store;
		if (mode === "legacy") {
			// Reproduce the previous adapter without the browser policy on the genuine IDB backend.
			const adapter = resolveSealStorePort(store);
			if (!adapter) throw new Error("missing store");
			const { browserCustody: _removed, ...legacy } = adapter;
			store = mintSealStorePort(legacy);
		}
		const result = await createSealVoter({
			authority,
			signer,
			store,
			expectedStorageIncarnation:
				"observation" in opened ? opened.observation.incarnation : opened.expectedStorageIncarnation,
		});
		if (!result.ok) return result;
		const vote = await result.voter.vote({
			...prepare,
			exactCanonicalCutValueBytes: encodeCanonical({
				...CUT_VALUE,
				previousAnchor: genesis.anchorDigest,
				closeReason: target,
			}),
		});
		if (vote.ok) unwrap(verifySealVoteCarrier({ authority, ...vote.stored }));
		return vote;
	} finally {
		await opened.close();
	}
}
it("reproduces two authentic conflicting votes under blind adoption, then rejects the raw seed", async () => {
	const name = crypto.randomUUID();
	const x = unwrap(await recover(name, "legacy", "X"));
	await removeDatabase(name);
	const y = unwrap(await recover(name, "legacy", "Y"));
	expect(y.stored.signature).not.toEqual(x.stored.signature);
	await removeDatabase(name);
	expect(await recover(name, "raw", "Y")).toEqual({ ok: false, reason: "BROWSER_CUSTODY_REQUIRED" });
});
it("requires persistence or an explicit stall label", async () => {
	await expect(
		openBrowserQuorumVoter({ databaseName: crypto.randomUUID(), policy: { custodyMode: "fate-shared-webcrypto" } })
	).rejects.toThrow("PERSISTENT_STORAGE_REQUIRED");
});
it("destroys signing authority on full database loss", async () => {
	expect(await evictionScenario()).toEqual({ refused: true, authorized: false, signed: false });
});
it.each(["voteSlots", "signerState", "storageMeta"])("fails closed on selective %s loss", async (store) => {
	const first = await member();
	const members = [first, await member(), await member()];
	const { voters, cut } = await roster(members);
	const local = voters[0];
	if (!local) throw new Error("missing voter");
	unwrap(await local.voter.vote({ ...prepare, exactCanonicalCutValueBytes: cut("X") }));
	await mutate(first.databaseName, store, (s) => {
		if (store === "storageMeta") s.put({ key: "incarnation", value: "a".repeat(64) });
		else s.clear();
	});
	expect(
		await local.voter.vote({ ...prepare, expectedRevision: 1, exactCanonicalCutValueBytes: cut("Y") })
	).toMatchObject({ ok: false, reason: "STORAGE_LOSS" });
	await Promise.all(members.map((m) => m.config.close()));
	await expect(openBrowserQuorumVoter({ databaseName: first.databaseName, policy })).rejects.toThrow("STORAGE_LOSS");
});
it("consults an independent exact-slot witness before signing even after seed recovery", async () => {
	const slots = new Map<string, string>();
	let offline = false;
	const witness: ExternalVoteWitness = {
		reserve({ targetDigest, ...slot }) {
			if (offline) throw new Error("offline");
			const key = JSON.stringify(slot);
			if (!slots.has(key)) slots.set(key, targetDigest);
			return Promise.resolve(slots.get(key) === targetDigest);
		},
	};
	const name = crypto.randomUUID();
	unwrap(await recover(name, witness, "X"));
	await removeDatabase(name);
	expect(await recover(name, witness, "Y")).toMatchObject({ ok: false, reason: "VOTE_CONFLICT" });
	offline = true;
	expect(await recover(name, witness, "X")).toMatchObject({ ok: false, reason: "WITNESS_UNAVAILABLE" });
	offline = false;
	unwrap(await recover(name, witness, "X"));
	expect(slots.size).toBe(1);
});

it("rejects a caller-supplied extractable Ed25519 key even with a stall label", async () => {
	const pair = (await crypto.subtle.generateKey("Ed25519", true, ["sign", "verify"])) as CryptoKeyPair;
	expect(pair.privateKey.extractable).toBe(true);
	const supplied = { ...policy, privateKey: pair.privateKey };
	await expect(openBrowserQuorumVoter({ databaseName: crypto.randomUUID(), policy: supplied })).rejects.toThrow(
		"BROWSER_CUSTODY_REQUIRED"
	);
});

it("serializes conflicting requests from two independently opened tabs before signing", async () => {
	const first = await member();
	const members = [first, await member(), await member()];
	const { voters, trust, cut } = await roster(members);
	const original = voters[0];
	if (!original) throw new Error("missing voter");
	const other = await openBrowserQuorumVoter({ databaseName: first.databaseName, policy });
	try {
		expect(other.signerPublicKey).toEqual(first.config.signerPublicKey);
		const { authority } = unwrap(openSealAuthority({ trust, signerPublicKey: other.signerPublicKey }));
		const { signer, store, expectedStorageIncarnation } = other;
		const { voter } = unwrap(await createSealVoter({ authority, signer, store, expectedStorageIncarnation }));
		const results = await Promise.all([
			original.voter.vote({ ...prepare, exactCanonicalCutValueBytes: cut("X") }),
			voter.vote({ ...prepare, exactCanonicalCutValueBytes: cut("Y") }),
		]);
		expect(results.filter((result) => result.ok)).toHaveLength(1);
		expect(results).toContainEqual({ ok: false, reason: "VOTE_CONFLICT" });
	} finally {
		await Promise.all([other.close(), ...members.map((m) => m.config.close())]);
	}
});
