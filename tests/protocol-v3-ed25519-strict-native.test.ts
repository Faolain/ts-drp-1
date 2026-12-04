import { ed25519 } from "@noble/curves/ed25519.js";
import { type Ed25519VerifyPath, observeEd25519Verifications } from "@ts-drp/protocol-v3/instrumentation";
import { createPrivateKey, createPublicKey, sign as nodeSign, randomBytes } from "node:crypto";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

import type * as StrictNative from "../packages/protocol-v3/src/internal/ed25519-strict-native.js";
import { verifyEd25519 } from "../packages/protocol-v3/src/internal/ed25519-verify.js";

// Acceptance profile ts-drp-ed25519-acceptance-v2 (docs/protocol/ed25519-acceptance-profile-v3-successor-v2.md):
// verifyEd25519 computes noble 2.2.0 zip215:false's answer through a byte pre-check, the Node/OpenSSL engine for
// accepts and noble for every other answer. These tests cover what the differential corpus does not: the fast path is
// what honest signatures take, a host whose native engine is missing or misbehaves still gets noble's answers, the memo is
// unchanged, and malformed inputs throw exactly as noble throws.

type Case = { group: string; sig: Uint8Array; msg: Uint8Array; pub: Uint8Array };
type Corpus = {
	RFC8032: Case[];
	signInput(): Case[];
	wycheproof(): Case[];
	zip215(): Case[];
	edgeCases(): Case[];
	malleations(count?: number): Case[];
};
type Strict = typeof StrictNative;

const PRODUCT = "../packages/protocol-v3/src/internal/ed25519-strict-native.js";
const corpus = (await import(join(import.meta.dirname, "fixtures/ed25519-differential/corpus.mjs"))) as Corpus;
const DER_PREFIX = Buffer.from("302e020100300506032b657004220420", "hex");
const outcome = (run: () => boolean): "accept" | "refuse" | "throw" => {
	try {
		return run() ? "accept" : "refuse";
	} catch {
		return "throw";
	}
};
const noble = (c: Case): "accept" | "refuse" | "throw" =>
	outcome(() => ed25519.verify(c.sig, c.msg, c.pub, { zip215: false }));

function honest(count: number): Case[] {
	return Array.from({ length: count }, (_, index) => {
		const priv = createPrivateKey({ key: Buffer.concat([DER_PREFIX, randomBytes(32)]), format: "der", type: "pkcs8" });
		const pub = Uint8Array.from(createPublicKey(priv).export({ format: "der", type: "spki" }).subarray(12));
		const msg = Uint8Array.from(randomBytes(32 + (index % 3)));
		return { group: "honest", sig: Uint8Array.from(nodeSign(null, msg, priv)), msg, pub };
	});
}

/**
 * A mixed corpus with accepts, refusals, cofactored-only accepts, small-order keys and malformed widths.
 * @returns The cases.
 */
function mixedCorpus(): Case[] {
	const wycheproof = corpus.wycheproof();
	return [
		...corpus.RFC8032,
		...corpus.signInput().slice(0, 48),
		...wycheproof,
		...corpus.zip215(),
		...corpus.edgeCases(),
		...corpus.malleations(2),
		...honest(8),
	];
}

async function freshStrict(getBuiltinModule: (id: string) => unknown): Promise<Strict> {
	vi.resetModules();
	vi.spyOn(process, "getBuiltinModule").mockImplementation(getBuiltinModule as typeof process.getBuiltinModule);
	return (await import(PRODUCT)) as Strict;
}

const realCrypto = process.getBuiltinModule("node:crypto");

/**
 * node:crypto that answers its self-test truly, then behaves as `after` for every later verify.
 * @param after - The verify every call after the two self-test calls makes.
 * @returns The stand-in engine.
 */
function engineAfterSelfTest(after: (...args: Parameters<typeof realCrypto.verify>) => boolean): typeof realCrypto {
	let calls = 0;
	return {
		...realCrypto,
		createPublicKey: realCrypto.createPublicKey,
		verify: ((...args: Parameters<typeof realCrypto.verify>) =>
			++calls <= 2 ? realCrypto.verify(...args) : after(...args)) as typeof realCrypto.verify,
	};
}

afterEach(() => {
	observeEd25519Verifications(undefined);
	vi.restoreAllMocks();
});

describe("ts-drp-ed25519-acceptance-v2 strict native verify", () => {
	it("verifies honest signatures through the native fast path, each computed once and then answered by the memo", () => {
		const seen: ("memo" | Ed25519VerifyPath | undefined)[] = [];
		observeEd25519Verifications((outcomeKind, path) => seen.push(outcomeKind === "memo" ? "memo" : path));
		const cases = honest(64);
		for (const c of cases) expect(verifyEd25519(c.sig, c.msg, c.pub)).toBe(true);
		for (const c of cases) expect(verifyEd25519(c.sig, c.msg, c.pub)).toBe(true);
		expect(seen).toEqual([...cases.map(() => "native"), ...cases.map(() => "memo")]);
	});

	it("keeps the memo's answers and noble's throws for malformed widths and types", () => {
		const [{ sig: validSig, msg: validMsg, pub: validPub }] = honest(1) as [Case];
		const cases: [unknown, unknown, unknown][] = [
			[validSig.subarray(0, 63), validMsg, validPub],
			[validSig, validMsg, validPub.subarray(0, 31)],
			[Array.from(validSig), validMsg, validPub],
			[validSig, "message", validPub],
		];
		for (const [sig, msg, pub] of cases) {
			const reference = outcome(() =>
				ed25519.verify(sig as Uint8Array, msg as Uint8Array, pub as Uint8Array, { zip215: false })
			);
			expect(reference).toBe("throw");
			expect(outcome(() => verifyEd25519(sig as Uint8Array, msg as Uint8Array, pub as Uint8Array))).toBe(reference);
		}
	});

	it("pins the pre-check's constants to noble's: p, L and the 8 small-order encodings", async () => {
		const strict = (await import(PRODUCT)) as Strict;
		const { Point } = ed25519;
		const order8 = Point.fromHex("c7176a703d4dd84fba3c0b760d10670f2a2053fa2c39ccc64ec7fd7792ac037a");
		const leBytes = (value: bigint): Uint8Array => {
			const out = new Uint8Array(32);
			for (let index = 0; index < 32; index++, value >>= BigInt(8)) out[index] = Number(value & BigInt(255));
			return out;
		};
		const [valid] = honest(1) as [Case];
		const withS = (s: bigint): Uint8Array => Uint8Array.of(...valid.sig.subarray(0, 32), ...leBytes(s));
		const L = Point.Fn.ORDER;
		const P = Point.Fp.ORDER;
		expect(strict.ed25519StrictByteRefusal(withS(L - BigInt(1)), valid.pub)).toBe(false);
		expect(strict.ed25519StrictByteRefusal(withS(L), valid.pub)).toBe(true);
		expect(strict.ed25519StrictByteRefusal(withS(BigInt(2) ** BigInt(256) - BigInt(1)), valid.pub)).toBe(true);
		const withR = (y: bigint, sign: number): Uint8Array => {
			const r = leBytes(y);
			r[31] = (r[31] ?? 0) | (sign << 7);
			return Uint8Array.of(...r, ...valid.sig.subarray(32));
		};
		// y < p is canonical, y >= p is not; x = 0 (y = 1 or p - 1) refuses only with the sign bit.
		expect(strict.ed25519StrictByteRefusal(withR(P - BigInt(2), 0), valid.pub)).toBe(false);
		expect(strict.ed25519StrictByteRefusal(withR(P, 0), valid.pub)).toBe(true);
		expect(strict.ed25519StrictByteRefusal(withR(P + BigInt(18), 1), valid.pub)).toBe(true);
		expect(strict.ed25519StrictByteRefusal(withR(BigInt(1), 0), valid.pub)).toBe(false);
		expect(strict.ed25519StrictByteRefusal(withR(BigInt(1), 1), valid.pub)).toBe(true);
		expect(strict.ed25519StrictByteRefusal(withR(P - BigInt(1), 0), valid.pub)).toBe(false);
		expect(strict.ed25519StrictByteRefusal(withR(P - BigInt(1), 1), valid.pub)).toBe(true);
		const small = new Set<string>();
		for (let k = 0, q = Point.ZERO; k < 8; k++, q = q.add(order8)) {
			small.add(Buffer.from(q.toBytes()).toString("hex"));
			expect(strict.ed25519StrictByteRefusal(valid.sig, q.toBytes())).toBe(true);
		}
		expect(small.size).toBe(8);
		expect(strict.ed25519StrictByteRefusal(valid.sig, valid.pub)).toBe(false);
	});

	const failures: [string, (id: string) => unknown][] = [
		["the host has no node:crypto (getBuiltinModule answers undefined)", (): undefined => undefined],
		[
			"getBuiltinModule throws",
			(): never => {
				throw new Error("no builtins");
			},
		],
		[
			"the engine has no Ed25519 keys (createPublicKey throws)",
			(): typeof realCrypto => ({
				...realCrypto,
				createPublicKey: (): never => {
					throw new Error("Unsupported key type");
				},
			}),
		],
		[
			"the engine passes its self-test, then every verify throws",
			(): typeof realCrypto =>
				engineAfterSelfTest((): never => {
					throw new Error("native failure");
				}),
		],
		[
			"the engine passes its self-test, then refuses everything",
			(): typeof realCrypto => engineAfterSelfTest((): boolean => false),
		],
		[
			"the engine fails its self-test by accepting everything",
			(): typeof realCrypto => ({ ...realCrypto, verify: ((): boolean => true) as typeof realCrypto.verify }),
		],
	];
	for (const [name, getBuiltinModule] of failures)
		it(`answers with noble when ${name}`, async () => {
			const strict = await freshStrict(getBuiltinModule);
			const cases = mixedCorpus();
			const answers = cases.map((c) => {
				let path: Ed25519VerifyPath | undefined;
				const answer = outcome(() => {
					const traced = strict.verifyEd25519StrictTraced(c.sig, c.msg, c.pub);
					path = traced.path;
					return traced.answer;
				});
				return { answer, path };
			});
			expect(answers.map(({ answer }) => answer)).toEqual(cases.map(noble));
			expect(answers.filter(({ path }) => path === "native")).toEqual([]);
			expect(answers.some(({ answer }) => answer === "accept")).toBe(true);
			expect(answers.some(({ answer }) => answer === "refuse")).toBe(true);
			expect(answers.some(({ answer }) => answer === "throw")).toBe(true);
		});

	it("with the real engine, gives noble's answers on the same mixed corpus and takes the fast path for its accepts", async () => {
		vi.resetModules();
		const strict = (await import(PRODUCT)) as Strict;
		expect(strict.ed25519NativeFastPathAvailable()).toBe(true);
		const cases = mixedCorpus();
		const traced = cases.map((c) => {
			try {
				return strict.verifyEd25519StrictTraced(c.sig, c.msg, c.pub);
			} catch {
				return { answer: undefined, path: "noble" as const };
			}
		});
		expect(traced.map(({ answer }) => (answer === undefined ? "throw" : answer ? "accept" : "refuse"))).toEqual(
			cases.map(noble)
		);
		expect(traced.filter(({ path }) => path === "native").length).toBeGreaterThan(48);
	});
});
