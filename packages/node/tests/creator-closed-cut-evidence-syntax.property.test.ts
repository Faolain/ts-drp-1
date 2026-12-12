import { encodeCanonical } from "@ts-drp/canonical";
import type { DetachedClosureCandidate } from "@ts-drp/control-plane";
import {
	CREATOR_AUTHOR_ISSUANCE_FRONTIERS_KIND,
	CREATOR_AUTHOR_SETTLEMENT_KIND,
} from "@ts-drp/protocol-v3/creator-author-issuance-frontiers";
import { CREATOR_ISSUANCE_RETIREMENT_KIND } from "@ts-drp/protocol-v3/creator-issuance-retirement";
import { digestBlob } from "@ts-drp/storage";
import fc from "fast-check";
import { readFileSync } from "node:fs";
import ts from "typescript";
import { describe, expect, it } from "vitest";

import { createCreatorCanonicalSyntaxReader } from "../src/internal/creator-snapshot-data.js";
import {
	exactCreatorTransitionOccurrence,
	uniqueCreatorTransitionCandidate,
} from "../src/internal/creator-transition-advance.js";

// The ordinary historical snapshot source now lends its call-local syntax reader to the closed-cut evidence opener,
// after its own selections over the same closure have filled it. For any closure, the opener must return the same
// result and hand its settlement / retirement / aggregate verifiers the same exact candidates with a caller's warmed
// reader as with its own fresh one, including when candidate bytes are rewritten in place between the caller's
// selections and the opener. The real opener body runs (extracted by name); the verifiers are recording premises.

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
	if (found.length !== 1 || only === undefined) throw Error(`CLOSED_CUT_SYNTAX_DECLARATION:${name}`);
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
const hex = (bytes: Uint8Array): string => Buffer.from(bytes).toString("hex");
type Candidate = DetachedClosureCandidate;

function harness(profile: string): Readonly<{ open(input: unknown, syntax: unknown): unknown; calls: unknown[] }> {
	const calls: unknown[] = [];
	const recorder =
		(name: string, result: unknown) =>
		(...args: unknown[]): unknown => {
			calls.push([
				name,
				...args
					.slice(0, 4)
					.map((value) =>
						(value as Candidate | undefined)?.bytes === undefined ? value : hex((value as Candidate).bytes)
					),
			]);
			return result;
		};
	const opener = execute<(input: unknown, syntax: unknown) => unknown>(
		`${declaration("openCreatorTransitionClosedCutEvidenceOwned")}\nopenCreatorTransitionClosedCutEvidenceOwned;`,
		{
			CREATOR_AUTHOR_ISSUANCE_FRONTIERS_KIND,
			CREATOR_AUTHOR_SETTLEMENT_KIND,
			CREATOR_ISSUANCE_RETIREMENT_KIND,
			createCreatorCanonicalSyntaxReader,
			exactCreatorTransitionOccurrence,
			openCreatorTransitionAggregateOwned: recorder("aggregate", { identity: { currentAclDigest: "agg" } }),
			openCreatorTransitionRetirementOwned: recorder("retirement", { identity: {} }),
			openCreatorTransitionSettlementOwned: recorder("settlement", { identity: { currentAclDigest: "acl" } }),
			settlementProfileFor: (): string => profile,
			uniqueCreatorTransitionCandidate,
		}
	);
	return {
		calls,
		open: (input, syntax): unknown => {
			const result = opener(input, syntax) as Record<string, unknown> | undefined;
			return result === undefined
				? undefined
				: Object.fromEntries(
						Object.entries(result).map(([key, value]) => [
							key,
							(value as Candidate | undefined)?.bytes === undefined ? value : hex((value as Candidate).bytes),
						])
					);
		},
	};
}

const mostly = <T>(good: T, ...rare: T[]): fc.Arbitrary<T> =>
	fc.oneof(
		{ weight: 12, arbitrary: fc.constant(good) },
		...rare.map((value) => ({ weight: 1, arbitrary: fc.constant(value) }))
	);
const value = fc.oneof(
	{ weight: 3, arbitrary: fc.record({ kind: fc.constant("drp-hard-epoch-cut"), epoch: mostly(3, 2, 4) }) },
	{
		weight: 3,
		arbitrary: fc.record({ kind: fc.constant("drp-seal-qc"), epoch: mostly(3, 2), phase: mostly("commit", "prepare") }),
	},
	{
		weight: 2,
		arbitrary: fc.record({
			kind: fc.constant(CREATOR_AUTHOR_SETTLEMENT_KIND),
			currentAclDigest: mostly<unknown>("acl", 7),
		}),
	},
	{ weight: 1, arbitrary: fc.record({ kind: fc.constant(CREATOR_ISSUANCE_RETIREMENT_KIND), n: fc.nat(3) }) },
	{ weight: 1, arbitrary: fc.record({ kind: fc.constant(CREATOR_AUTHOR_ISSUANCE_FRONTIERS_KIND), n: fc.nat(3) }) },
	{
		weight: 2,
		arbitrary: fc.record({
			kind: fc.constantFrom("drp-v3-latched-acl", "drp-anchor-trust-state", "v3-live-generation-2"),
			epoch: mostly(3, 4),
		}),
	},
	{ weight: 1, arbitrary: fc.oneof(fc.integer(), fc.string()) }
);

describe("closed-cut evidence opener with a caller's warmed syntax reader", () => {
	it("returns the same evidence and hands its verifiers the same candidates", () => {
		let opened = 0;
		fc.assert(
			fc.property(
				fc
					.tuple(
						fc.option(fc.record({ kind: fc.constant("drp-hard-epoch-cut"), epoch: mostly(3, 2) }), { freq: 12 }),
						fc.option(
							fc.record({ kind: fc.constant("drp-seal-qc"), epoch: mostly(3, 2), phase: mostly("commit", "prepare") }),
							{ freq: 12 }
						),
						fc.option(
							fc.record({
								kind: fc.constant(CREATOR_AUTHOR_SETTLEMENT_KIND),
								currentAclDigest: mostly<unknown>("acl", 7),
							}),
							{ freq: 8 }
						),
						fc.oneof(
							{ weight: 5, arbitrary: fc.constant(null) },
							{ weight: 1, arbitrary: fc.record({ kind: fc.constant(CREATOR_ISSUANCE_RETIREMENT_KIND), n: fc.nat(3) }) }
						),
						fc.oneof(
							{ weight: 5, arbitrary: fc.constant(null) },
							{
								weight: 1,
								arbitrary: fc.record({ kind: fc.constant(CREATOR_AUTHOR_ISSUANCE_FRONTIERS_KIND), n: fc.nat(3) }),
							}
						),
						fc.array(value, { maxLength: 2 }),
						fc.array(mostly(false, true), { minLength: 7, maxLength: 7 })
					)
					.map(([cut, qc, settlement, retirement, aggregate, rest, truncate]) =>
						[cut, qc, settlement, retirement, aggregate, ...rest]
							.filter((item) => item !== null)
							.slice(0, 7)
							.map((item, index) => ({ value: item as unknown, truncate: truncate[index] === true }))
					),
				fc.constantFrom("v1", "v1", "legacy"),
				fc.option(fc.record({ index: fc.nat(6), with: value }), { freq: 3 }),
				fc.boolean(),
				(raw, profile, rewrite, currentTrust) => {
					const candidates: Candidate[] = raw.map((entry) => {
						const encoded = encodeCanonical(entry.value);
						const bytes = entry.truncate ? encoded.slice(0, Math.max(0, encoded.byteLength - 1)) : encoded;
						const digest = digestBlob(bytes);
						if (!digest.ok) throw Error("CLOSED_CUT_SYNTAX_DIGEST");
						return { bytes, ref: { digest: digest.value, byteLength: bytes.byteLength } };
					});
					const input = {
						closure: { candidates, closure: candidates.map((candidate) => candidate.ref) },
						floorTrust: { objectId: "room", currentEpoch: 4, currentAnchorDigest: "h4", profileId: "profile" },
						...(currentTrust ? { currentTrust: { objectId: "room", currentEpoch: 3 } } : {}),
					};
					// The caller's own selections fill a reader first, as the ordinary source's do.
					const warmed = createCreatorCanonicalSyntaxReader();
					for (const kind of ["drp-anchor-trust-state", "drp-v3-latched-acl", "v3-live-generation-2"])
						uniqueCreatorTransitionCandidate(candidates, kind, undefined, undefined, warmed);
					const target = rewrite === null ? undefined : candidates[rewrite.index % candidates.length];
					if (rewrite !== null && target !== undefined) {
						const next = encodeCanonical(rewrite.with);
						if (next.byteLength === target.bytes.byteLength) target.bytes.set(next);
					}
					const cold = harness(profile),
						warm = harness(profile);
					const expected = cold.open(input, undefined);
					expect(warm.open(input, warmed)).toEqual(expected);
					expect(warm.calls).toEqual(cold.calls);
					if (expected !== undefined) opened++;
				}
			),
			{ numRuns: 1500 }
		);
		expect(opened).toBeGreaterThan(100);
	});
});
