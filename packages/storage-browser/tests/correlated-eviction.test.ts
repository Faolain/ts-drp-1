import "fake-indexeddb/auto";
import { openCertifiedSuccessorTrust } from "@ts-drp/protocol-v3/creator-close";
import { expect, it } from "vitest";

import { browserVoterCustodyHealth, openBrowserQuorumVoter } from "../src/seal-signing.js";
import { activeRoster, hex, member, policy, removeDatabase, roster, unwrap } from "./fixtures/quorum.js";

for (const n of [3, 4]) {
	const q = n - 1;
	for (let mask = 0; mask < 2 ** n; mask++) {
		it(`${q}-of-${n} eviction mask ${mask} preserves safety, progresses iff q survive`, async () => {
			const members = await Promise.all(Array.from({ length: n }, member));
			const { voters, cut, certify } = await roster(members);
			const x = cut("X");
			for (const { voter } of voters)
				unwrap(await voter.vote({ phase: "prepare", round: 0, expectedRevision: 0, exactCanonicalCutValueBytes: x }));
			const survives = (i: number): boolean => (mask & (1 << i)) === 0;
			for (const [i, { databaseName, config }] of members.entries()) {
				if (survives(i)) continue;
				await config.close();
				await removeDatabase(databaseName);
				await expect(
					openBrowserQuorumVoter({ databaseName, policy: { ...policy, expectedPublicKey: config.signerPublicKey } })
				).rejects.toThrow("STORAGE_LOSS");
			}
			const live = voters.filter((_, i) => survives(i));
			expect(await certify(live, cut("Y"), "prepare")).toBe(false);
			const progress = (await certify(live, x, "prepare")) && (await certify(live, x, "commit"));
			expect(Boolean(progress)).toBe(live.length >= q);
			expect(await certify(live, cut("Y"), "commit")).toBe(false);
			await Promise.all(members.filter((_, i) => survives(i)).map((m) => m.config.close()));
		});
	}
	it(`${q}-of-${n} certifies fresh keys before the original cohort is evicted`, async () => {
		const members = await Promise.all(Array.from({ length: n }, member));
		const replacements = await Promise.all(Array.from({ length: n }, member));
		const { trust, cut, certify, voters, signerSet } = await roster(members);
		const next = signerSet.map(({ signerId }, i) => {
			const replacement = replacements[i];
			if (!replacement) throw new Error("missing replacement");
			return { signerId, publicKey: hex(replacement.config.signerPublicKey) };
		});
		const value = cut("early handoff", next);
		await certify(voters, value, "prepare");
		const qc = await certify(voters, value, "commit");
		if (!qc) throw new Error("handoff failed");
		const successor = unwrap(
			openCertifiedSuccessorTrust({
				currentTrust: trust,
				exactCanonicalCommitQcBytes: qc,
				exactCanonicalCutValueBytes: value,
			})
		);
		for (const { config, databaseName } of members) {
			await config.close();
			await removeDatabase(databaseName);
		}
		const rotated = await activeRoster(replacements, successor.trust, successor.successorAnchorDigest, next);
		const live = rotated.voters.slice(1);
		const y = rotated.cut("scheduled");
		await rotated.certify(live, y, "prepare");
		expect(await rotated.certify(live, y, "commit")).toBeInstanceOf(Uint8Array);
		await Promise.all(replacements.map((m) => m.config.close()));
	});
}
it("warns at five days or immediately without persistence", () => {
	const input = {
		...policy,
		lastActiveAtMs: 100,
		trustLabel: policy.correlatedEvictionTrustLabel,
		storagePersisted: true,
		nowMs: 100,
	};
	const health = browserVoterCustodyHealth(input);
	expect(health.needsProactiveHandoff).toBe(false);
	expect(browserVoterCustodyHealth({ ...input, nowMs: 100 + 5 * 86400000 })).toMatchObject({
		needsProactiveHandoff: true,
		correlatedEvictionWarning: true,
	});
	expect(browserVoterCustodyHealth({ ...input, storagePersisted: false }).needsProactiveHandoff).toBe(true);
});
