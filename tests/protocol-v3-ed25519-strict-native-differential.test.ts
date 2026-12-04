import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { availableParallelism } from "node:os";
import { dirname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { Worker } from "node:worker_threads";
import { expect, it } from "vitest";

// Acceptance profile ts-drp-ed25519-acceptance-v2 (docs/protocol/ed25519-acceptance-profile-v3-successor-v2.md), governed
// evidence. The accepted set is noble 2.2.0 zip215:false; the product computes it with a byte pre-check, the native
// (Node/OpenSSL) engine for accepts, and noble for every other answer
// (packages/protocol-v3/src/internal/ed25519-strict-native.ts). The answer is noble's by construction if two claims hold,
// and this test checks both on every case:
//   (i)  every signature the native engine accepts after the pre-check, noble accepts;
//   (ii) the pre-check refuses exactly noble's byte-level refusals (from noble's own decoding, S range and small-order
//        check).
// It also checks that every valid-cofactored, invalid-cofactorless case (torsion in R or A) takes the noble fallback and
// gets noble's answer, and that the product never disagrees with noble (accept, refuse, or throw).
// Corpora (tests/fixtures/ed25519-differential): Wycheproof, RFC 8032 section 7.1, djb's sign.input, ZIP 215, the "Taming
// the many EdDSAs" edge cases, generated malleations over 256 keys, and a random fuzz (every 50th case a crafted
// torsion case). Tiers: the fast tier (CI, every PR) fuzzes 20,000 cases; the nightly tier sets
// ED25519_DIFFERENTIAL_FUZZ=1000000.

type Group = { cases: number; nobleAccepted: number; rawNodeDiffers: number; paths: Record<string, number> };
type Tally = {
	cases: number;
	nobleAccepted: number;
	nobleThrew: number;
	disagreements: unknown[];
	claimI: unknown[];
	claimII: unknown[];
	cofactoredOnly: { cases: number; fallbackWithNobleAnswer: number; violations: unknown[] };
	wycheproofExpectedVsNoble: number;
	groups: Record<string, Group>;
};
type Checks = { newTally(): Tally; merge(into: Tally, from: Tally): Tally };
type Corpus = { RFC8032: { sig: Uint8Array; pub: Uint8Array }[]; signInput(): { sig: Uint8Array; pub: Uint8Array }[] };

const ROOT = resolve(import.meta.dirname, "..");
const DIR = join(import.meta.dirname, "fixtures/ed25519-differential");
const PRODUCT = join(ROOT, "packages/protocol-v3/src/internal/ed25519-strict-native.ts");
const FUZZ = Number(process.env.ED25519_DIFFERENTIAL_FUZZ ?? 20_000);
const MALLEATION_KEYS = Number(process.env.ED25519_DIFFERENTIAL_MALLEATION_KEYS ?? 256);
const checks = (await import(join(DIR, "checks.mjs"))) as Checks;
const corpus = (await import(join(DIR, "corpus.mjs"))) as Corpus;
const hex = (bytes: Uint8Array): string => Buffer.from(bytes).toString("hex");
const summary = (t: Tally): Record<string, unknown> => ({
	cases: t.cases,
	nobleAccepted: t.nobleAccepted,
	nobleThrew: t.nobleThrew,
	disagreements: t.disagreements.length,
	claimI: t.claimI.length,
	claimII: t.claimII.length,
	cofactoredOnly: { ...t.cofactoredOnly, violations: t.cofactoredOnly.violations.length },
	wycheproofExpectedVsNoble: t.wycheproofExpectedVsNoble,
	groups: t.groups,
});

it("ts-drp-ed25519-acceptance-v2: the product wrapper answers what noble zip215:false answers; claims (i) and (ii) hold on every case", async () => {
	// The reference is the exact noble the product depends on, resolved from the product's own package.
	const noblePath = createRequire(PRODUCT).resolve("@noble/curves/ed25519.js");
	const nobleUrl = pathToFileURL(noblePath).href;
	const noblePackage = JSON.parse(readFileSync(join(dirname(noblePath), "package.json"), "utf8")) as {
		name: string;
		version: string;
	};
	expect(noblePackage.name).toBe("@noble/curves");
	expect(noblePackage.version).toBe("2.2.0");
	// RFC 8032 section 7.1 TEST 1-3 are also the first three sign.input lines.
	const input = corpus.signInput();
	for (const [index, vector] of corpus.RFC8032.entries()) {
		expect(hex(input[index]?.pub ?? new Uint8Array())).toBe(hex(vector.pub));
		expect(hex(input[index]?.sig ?? new Uint8Array())).toBe(hex(vector.sig));
	}
	const workers = Math.max(1, Math.min(availableParallelism(), 8));
	const per = Math.ceil(FUZZ / workers);
	const parts = await Promise.all(
		Array.from(
			{ length: workers },
			(_, worker) =>
				new Promise<{ tally: Tally; nativeFastPath: boolean; statics: number }>((done, fail) => {
					const thread = new Worker(join(DIR, "worker.mjs"), {
						workerData: {
							worker,
							workers,
							fuzzStart: worker * per,
							fuzzCount: Math.max(0, Math.min(per, FUZZ - worker * per)),
							adversarialEvery: 50,
							malleationKeys: Math.ceil(MALLEATION_KEYS / workers),
							productUrl: pathToFileURL(PRODUCT).href,
							nobleUrl,
						},
					});
					thread.once("message", done);
					thread.once("error", fail);
				})
		)
	);
	const all = parts.reduce((into, part) => checks.merge(into, part.tally), checks.newTally());
	console.info(
		"ED25519_V2_DIFFERENTIAL",
		JSON.stringify({ fuzz: FUZZ, malleationKeys: MALLEATION_KEYS, workers, ...summary(all) })
	);
	console.info(
		"ED25519_V2_DETAIL",
		JSON.stringify({
			disagreements: all.disagreements.slice(0, 10),
			claimI: all.claimI.slice(0, 10),
			claimII: all.claimII.slice(0, 10),
			cofactoredOnly: all.cofactoredOnly.violations.slice(0, 10),
		})
	);
	// Every worker ran the native fast path (a Node/OpenSSL host); otherwise claim (i) was not exercised by the product.
	expect(parts.map((part) => part.nativeFastPath)).toEqual(parts.map(() => true));
	const fuzzCases = Object.entries(all.groups)
		.filter(([name]) => name.startsWith("fuzz:"))
		.reduce((n, [, g]) => n + g.cases, 0);
	expect(fuzzCases).toBe(FUZZ);
	const validFuzz = all.groups["fuzz:valid"];
	expect(validFuzz?.paths, "every valid fuzz signature takes the native fast path").toEqual({
		native: validFuzz?.cases,
	});
	expect(all.groups["sign.input"]?.paths).toEqual({ native: 1024 });
	expect(all.cofactoredOnly.cases, "valid-cofactored, invalid-cofactorless cases exercised").toBeGreaterThan(0);
	expect(all.wycheproofExpectedVsNoble, "Wycheproof valid/invalid expectations against noble").toBe(0);
	expect(all.claimI, "claim (i): a native accept after the pre-check is a noble accept").toEqual([]);
	expect(all.claimII, "claim (ii): the pre-check refuses exactly noble's byte-level refusals").toEqual([]);
	expect(all.cofactoredOnly.violations, "cofactored-only cases take the noble fallback and get noble's answer").toEqual(
		[]
	);
	expect(all.disagreements, "noble zip215:false vs the product wrapper").toEqual([]);
}, 3_600_000);
