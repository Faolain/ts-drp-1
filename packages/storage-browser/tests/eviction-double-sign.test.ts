import "fake-indexeddb/auto";
import { ed25519 } from "@noble/curves/ed25519.js";
import { encodeCanonical } from "@ts-drp/canonical";
import { createRecoverableFinalitySigner } from "@ts-drp/keychain/finality";
import { installCertifiedAnchorTrustRoot } from "@ts-drp/protocol-v3";
import { openSealAuthority, verifySealVoteCarrier } from "@ts-drp/protocol-v3/seal";
import { createSealVoter, type SealVoterHandle } from "@ts-drp/seal";
import { mintSealStorePort, resolveSealStorePort } from "@ts-drp/seal/internal/storage-port";
import { createSealPacemaker } from "@ts-drp/seal/pacemaker";
import { expect, it, vi } from "vitest";

import { installInput, makeCertifiedGenesis } from "../../../tests/fixtures/phase-3b-v3/certified-genesis-contract.js";
import { CUT_VALUE, OBJECT_ID } from "../../../tests/fixtures/phase-5-v3/seal-contract.js";
import { type ExternalVoteWitness, openBrowserQuorumVoter, openBrowserSealVoteStore } from "../src/seal-signing.js";
import { epochWitness } from "./fixtures/epoch-witness.js";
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
			store = mintSealStorePort({ ...adapter, browserCustody: "node" });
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
			expectedRevision: result.voter.status().revision,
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
async function witnessed(witness = epochWitness()): Promise<
	Awaited<ReturnType<typeof member>> & {
		reopen(): ReturnType<typeof openBrowserQuorumVoter>;
		signGenesis(digest: Uint8Array): Uint8Array;
	}
> {
	const seed = crypto.getRandomValues(new Uint8Array(32));
	const databaseName = crypto.randomUUID();
	const reopen = async (): ReturnType<typeof openBrowserQuorumVoter> => {
		const { signer, publicKey } = await createRecoverableFinalitySigner({ seed: seed.slice() });
		return openBrowserQuorumVoter({
			databaseName,
			policy: { custodyMode: "external-witness", signer, signerPublicKey: publicKey, witness, witnessTimeoutMs: 50 },
		});
	};
	return {
		databaseName,
		reopen,
		config: await reopen(),
		signGenesis: (digest: Uint8Array): Uint8Array => ed25519.sign(digest, seed),
	};
}
it("blocks B after eviction between A+B committing X and B+C attempting Y in round 1", async () => {
	const b = await witnessed(),
		members = [await member(), b, await member()];
	const { voters, certify, cut, trust } = await roster(members);
	const ab = voters.slice(0, 2),
		original = voters[1],
		c = voters[2];
	if (!original || !c) throw new Error("missing voters");
	expect(await certify(ab, cut("X"), "prepare")).toBeInstanceOf(Uint8Array);
	expect(await certify(ab, cut("X"), "commit")).toBeInstanceOf(Uint8Array);
	await b.config.close();
	await removeDatabase(b.databaseName);
	b.config = await b.reopen();
	try {
		const { store, signer, expectedStorageIncarnation } = b.config;
		const { authority } = unwrap(openSealAuthority({ trust, signerPublicKey: b.config.signerPublicKey }));
		const { voter } = unwrap(await createSealVoter({ authority, store, signer, expectedStorageIncarnation }));
		expect(voter.status().lockedValueDigest).toBeNull();
		const change = { expectedRevision: 0, round: 1 };
		expect(await c.voter.roundChange(change)).toMatchObject({ ok: true });
		expect(await voter.roundChange(change)).toEqual({ ok: false, reason: "STORAGE_LOSS" });
		const bc = [{ authority, voter }, c];
		expect(await certify(bc, cut("Y"), "prepare", 1)).toBe(false);
		expect(await certify(bc, cut("Y"), "commit", 1)).toBe(false);
		expect(voter.status()).toMatchObject({ revision: 0, terminal: true });
	} finally {
		await Promise.all(members.map((m) => m.config.close()));
	}
});
it("retires old votes, votes again and reopens with the new custody checkpoint", async () => {
	const first = await member(),
		members = [first, await member(), await member()];
	const { voters, certify, cut } = await roster(members);
	const local = voters[0];
	if (!local) throw new Error("missing voter");
	try {
		const active = voters.slice(0, 2);
		for (const round of [0, 1]) expect(await certify(active, cut("X"), "prepare", round)).toBeInstanceOf(Uint8Array);
		const { voter, authority } = local;
		expect(await voter.retireDetails({ expectedRevision: voter.status().revision })).toMatchObject({
			ok: true,
			retiredBeforeRound: 1,
		});
		unwrap(
			await voter.vote({
				phase: "commit",
				round: 1,
				expectedRevision: voter.status().revision,
				exactCanonicalCutValueBytes: cut("X"),
			})
		);
		await first.config.close();
		first.config = await openBrowserQuorumVoter({ databaseName: first.databaseName, policy });
		const { store, signer, expectedStorageIncarnation } = first.config;
		const reopened = unwrap(await createSealVoter({ authority, store, signer, expectedStorageIncarnation }));
		expect(
			await reopened.voter.roundChange({ round: 2, expectedRevision: reopened.voter.status().revision })
		).toMatchObject({ ok: true });
	} finally {
		await Promise.all(members.map((m) => m.config.close()));
	}
});
it("keeps witness reservations across reopen and rejects same-slot seed recovery", async () => {
	const name = crypto.randomUUID(),
		witness = epochWitness();
	unwrap(await recover(name, witness, "X"));
	unwrap(await recover(name, witness, "X"));
	expect(await recover(name, witness, "Y")).toMatchObject({ ok: false, reason: "VOTE_CONFLICT" });
	await removeDatabase(name);
	expect(await recover(name, witness, "Y")).toMatchObject({ ok: false, reason: "STORAGE_LOSS" });
});
it("does not consume a witness slot for a locally locked proposal", async () => {
	const witness = epochWitness();
	const reserve = vi.spyOn(witness, "reserve");
	const members = [await witnessed(witness), await member(), await member()];
	try {
		const { voters, certify, cut } = await roster(members);
		const local = voters[0];
		if (!local) throw new Error("missing voter");
		expect(await certify(voters.slice(0, 2), cut("X"), "prepare")).toBeInstanceOf(Uint8Array);
		const input = { phase: "prepare" as const, round: 1, expectedRevision: local.voter.status().revision };
		reserve.mockClear();
		expect(await local.voter.vote({ ...input, exactCanonicalCutValueBytes: cut("Y") })).toMatchObject({
			ok: false,
			reason: "LOCKED_VALUE_CONFLICT",
		});
		expect(reserve).not.toHaveBeenCalled();
		unwrap(await local.voter.vote({ ...input, exactCanonicalCutValueBytes: cut("X") }));
	} finally {
		await Promise.all(members.map((m) => m.config.close()));
	}
});
it("uses an existing persistence grant in workers without persist()", async () => {
	vi.stubGlobal("navigator", { storage: { persisted: () => Promise.resolve(true) } });
	try {
		const config = await openBrowserQuorumVoter({
			databaseName: crypto.randomUUID(),
			policy: { custodyMode: "fate-shared-webcrypto" },
		});
		expect(config.health().storagePersisted).toBe(true);
		await config.close();
	} finally {
		vi.unstubAllGlobals();
	}
});
it("retries a timed-out witness and stops even during another outage", async () => {
	const durable = epochWitness();
	let attempts = 0;
	const b = await witnessed({
		...durable,
		reserve(slot, id) {
			attempts++;
			return attempts === 2 ? durable.reserve(slot, id) : new Promise(() => {});
		},
	});
	const members = [b, await member(), await member()];
	const { voters } = await roster(members);
	const local = voters[0];
	if (!local) throw new Error("missing voter");
	const { pacemaker } = unwrap(
		await createSealPacemaker({ ...local, store: b.config.store, metrics: { traceFunc: (_, op) => op } })
	);
	try {
		await vi.waitFor(() => expect(local.voter.status().enteredRound).toBe(1), { timeout: 4000 });
		await vi.waitFor(() => expect(attempts).toBe(3), { timeout: 3500, interval: 5 });
	} finally {
		await pacemaker.stop();
		await Promise.all(members.map((m) => m.config.close()));
	}
}, 10000);
