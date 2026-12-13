import { decodeCanonical, encodeCanonical } from "@ts-drp/canonical";
import { digestBlob } from "@ts-drp/storage";
import fc from "fast-check";
import { readFileSync } from "node:fs";
import ts from "typescript";
import { describe, expect, it } from "vitest";

import {
	canonicalCreatorDataRecord,
	createCreatorCanonicalSyntaxReader,
} from "../src/internal/creator-snapshot-data.js";
import { uniqueCreatorTransitionCandidate } from "../src/internal/creator-transition-advance.js";

// With no evidence job, the recovery source opener now passes its call-local syntax reader to
// openCreatorSnapshotRecoverySourceTrustFromVerifiedBranch. For any closure and signed branch, the source must return
// the same result, and hand its checkpoint verifiers the same exact bytes and expectations, with the reader as
// without it. The real source body runs (extracted by name); the verifiers are deterministic premises that read the
// bytes they are given.

const path = new URL("../src/internal/creator-transition-advance.ts", import.meta.url);
const ast = ts.createSourceFile(path.pathname, readFileSync(path, "utf8"), ts.ScriptTarget.Latest, true);
// The extracted declarations and their transpiled form depend only on the source file, so each is computed once
// per file; every harness still evaluates a fresh copy of the body bound to its own recording premises. (Doing the
// extraction and ts.transpile per harness, twice per case, was most of this property's run time.)
const declarations = new Map<string, string>();
function declaration(name: string): string {
	const cached = declarations.get(name);
	if (cached !== undefined) return cached;
	const found = ast.statements.filter(
		(node): node is ts.FunctionDeclaration => ts.isFunctionDeclaration(node) && node.name?.text === name
	);
	const [only] = found;
	if (found.length !== 1 || only === undefined) throw Error(`BRANCH_SOURCE_SYNTAX_DECLARATION:${name}`);
	const text = only.getText(ast).replace(/^export /, "");
	declarations.set(name, text);
	return text;
}
const compiled = new Map<string, (...premises: unknown[]) => unknown>();
function execute<T>(source: string, context: Record<string, unknown>): T {
	const names = Object.keys(context);
	const key = `${names.join(",")}\n${source}`;
	let evaluate = compiled.get(key);
	if (evaluate === undefined) {
		const js = ts.transpile(source, { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext });
		evaluate = new Function(...names, `return eval(${JSON.stringify(js)});`) as (...premises: unknown[]) => unknown;
		compiled.set(key, evaluate);
	}
	return evaluate(...Object.values(context)) as T;
}

const hex = (bytes: unknown): unknown => (bytes instanceof Uint8Array ? Buffer.from(bytes).toString("hex") : bytes);
const plain = (value: unknown): unknown =>
	value instanceof Uint8Array
		? hex(value)
		: Array.isArray(value)
			? value.map(plain)
			: value !== null && typeof value === "object"
				? Object.fromEntries(Object.entries(value).map(([key, item]) => [key, plain(item)]))
				: value;

function harness(): Readonly<{ source(input: unknown, syntax: unknown): unknown; calls: unknown[] }> {
	const calls: unknown[] = [];
	const verifier =
		(name: string) =>
		(input: Record<string, unknown>): unknown => {
			calls.push([name, plain(input)]);
			const row = decodeCanonical(
				(input.exactCanonicalCurrentTrustStateRecordBytes ?? input.exactCanonicalTrustStateRecordBytes) as Uint8Array
			) as Record<string, unknown>;
			const qc = decodeCanonical(input.exactCanonicalCommitQcBytes as Uint8Array) as Record<string, unknown>;
			const epoch = Number(row.currentEpoch);
			const trustFor = (value: number): unknown => ({
				objectId: "room",
				currentEpoch: value,
				currentAnchorDigest: `h${value}`,
				genesisAnchorDigest: "h0",
				profileId: "profile",
			});
			return qc.valid !== true
				? { ok: false, reason: "qc" }
				: name === "successor"
					? { ok: true, trust: trustFor(epoch) }
					: { ok: true, currentTrust: trustFor(epoch), predecessorTrust: trustFor(epoch - 1) };
		};
	const source = execute<(input: unknown, charge: (bytes: Uint8Array) => boolean, syntax: unknown) => unknown>(
		`${["failure", "record", "openCreatorSnapshotRecoverySourceTrustFromVerifiedBranch"].map(declaration).join("\n")}
		openCreatorSnapshotRecoverySourceTrustFromVerifiedBranch;`,
		{
			canonicalCreatorDataRecord,
			decodeCanonical,
			encodeCanonical,
			openCreatorCheckpointTrust: verifier("checkpoint"),
			openCreatorForwardPromotionCheckpointTrust: verifier("forward"),
			openCreatorSuccessorTrust: verifier("successor"),
			uniqueCreatorTransitionCandidate,
		}
	);
	return {
		calls,
		source: (input, syntax): unknown => {
			const charged: string[] = [];
			const result = source(input, (bytes) => (charged.push(String(hex(bytes))), true), syntax);
			return { result: plain(result), charged };
		},
	};
}

// Each perturbation is rare (mostly(good, ...rare)) so sources commonly open, while every refusal is reached.
const mostly = <T>(good: T, ...rare: T[]): fc.Arbitrary<T> =>
	fc.oneof(
		{ weight: 16, arbitrary: fc.constant(good) },
		...rare.map((value) => ({ weight: 1, arbitrary: fc.constant(value) }))
	);
type Raw = Readonly<{ value: unknown; truncate: boolean; order: number }>;
const entry = (value: fc.Arbitrary<unknown>): fc.Arbitrary<Raw> =>
	fc.record({ value, truncate: mostly(false, true), order: fc.integer() });
const shape = fc.record({
	n: mostly(4, 1, 2, 3),
	shift: mostly(0, 1, -1),
	valid: mostly(true, false),
	phase: mostly("commit", "prepare"),
	forward: mostly(false, true),
	genesis: mostly("h0", "hx"),
	profile: mostly("profile", "other"),
});
const noise = fc.oneof(
	fc.record({
		kind: fc.constantFrom("drp-anchor-trust-state", "drp-hard-epoch-cut", "drp-seal-qc"),
		epoch: fc.integer({ min: 0, max: 4 }),
		currentEpoch: fc.integer({ min: 0, max: 4 }),
		phase: fc.constant("commit"),
	}),
	fc.record({ kind: fc.constantFrom("drp-v3-latched-acl", "other"), epoch: fc.integer({ min: 0, max: 4 }) }),
	fc.oneof(fc.integer(), fc.string())
);
const sourceArbitrary = shape.chain(({ n, shift, valid, phase, forward, genesis, profile }) =>
	fc.record({
		raw: fc
			.tuple(
				fc.option(
					entry(
						fc.constant({
							kind: "drp-anchor-trust-state",
							objectId: "room",
							currentEpoch: n,
							currentAnchorDigest: `h${n + shift}`,
							genesisAnchorDigest: genesis,
							profileId: profile,
						})
					),
					{ freq: 16 }
				),
				fc.option(
					entry(fc.constant({ kind: "drp-hard-epoch-cut", epoch: n - 1, ...(forward ? { forwardPromotion: 1 } : {}) })),
					{ freq: 16 }
				),
				fc.option(entry(fc.constant({ kind: "drp-seal-qc", epoch: n - 1, phase, valid })), { freq: 16 }),
				fc.array(entry(noise), { maxLength: 4 })
			)
			.map(([carrier, cut, qc, rest]) =>
				[carrier, cut, qc, ...rest]
					.filter((item): item is Raw => item !== null)
					.sort((left, right) => left.order - right.order)
					.slice(0, 7)
			),
		envelopeEpochs: fc
			.shuffledSubarray([0, 1, 2, 3, 4], { minLength: 0 })
			.map((epochs) => (epochs.includes(n - 1) ? epochs : [...epochs, n - 1])),
	})
);

describe("signed-branch recovery source with and without the opener's syntax reader", () => {
	it("returns the same result and hands its verifiers the same exact inputs", () => {
		let opened = 0;
		fc.assert(
			fc.property(sourceArbitrary, ({ raw, envelopeEpochs }) => {
				const candidates = raw.map(({ value, truncate }) => {
					const encoded = encodeCanonical(JSON.parse(JSON.stringify(value)) as unknown);
					const bytes = truncate ? encoded.slice(0, Math.max(0, encoded.byteLength - 1)) : encoded;
					const digest = digestBlob(bytes);
					if (!digest.ok) throw Error("BRANCH_SOURCE_SYNTAX_DIGEST");
					return { bytes, ref: { digest: digest.value, byteLength: bytes.byteLength } };
				});
				const pinRecord = {
					kind: "drp-anchor-trust-state",
					objectId: "room",
					currentEpoch: 0,
					currentAnchorDigest: "h0",
					genesisAnchorDigest: "h0",
					profileId: "profile",
					exactCanonicalCurrentAnchorPreimageBytes: encodeCanonical({ epoch: 0 }),
					detachedCurrentAnchorSignature: new Uint8Array(64),
				};
				const input = {
					closure: { candidates, closure: candidates.map((value) => value.ref) },
					currentTrust: {
						objectId: "room",
						currentEpoch: 4,
						currentAnchorDigest: "h4",
						genesisAnchorDigest: "h0",
						profileId: "profile",
					},
					envelopes: envelopeEpochs.map((value) => ({
						objectId: "room",
						exactCanonicalAnchorPreimageBytes: encodeCanonical({ epoch: value }),
						detachedAnchorSignature: new Uint8Array(64).fill(value),
						exactCanonicalParametersCarrierBytes: encodeCanonical({ limit: 64 }),
					})),
					chain: { identities: [4, 3, 2, 1, 0].map((value) => ({ epoch: value, anchorDigest: `h${value}` })) },
					pin: {
						trust: {
							objectId: "room",
							currentEpoch: 0,
							currentAnchorDigest: "h0",
							genesisAnchorDigest: "h0",
							profileId: "profile",
						},
					},
					pinRecord,
					pinBytes: encodeCanonical(pinRecord),
				};
				const cold = harness(),
					warm = harness();
				const expected = cold.source(input, undefined);
				expect(warm.source(input, createCreatorCanonicalSyntaxReader())).toEqual(expected);
				expect(warm.calls).toEqual(cold.calls);
				if ((expected as { result: { ok: boolean } }).result.ok) opened++;
			}),
			{ numRuns: 1500 }
		);
		// Not vacuous: generated sources reach a successful open.
		expect(opened).toBeGreaterThan(300);
	});
});
