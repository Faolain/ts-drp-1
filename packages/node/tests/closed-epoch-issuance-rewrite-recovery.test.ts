import { compareBytes, decodeCanonical, encodeCanonical, hashDomain } from "@ts-drp/canonical";
import { readFileSync } from "node:fs";
import * as ts from "typescript";
import { describe, expect, it } from "vitest";

import { expectPresent } from "./helpers/expect-present.js";
import { d109bCommit } from "../../../tests/fixtures/phase-6b/issuance-retention-contract.js";
import {
	type DurableIssuanceRetirementControl,
	issuanceRetirementCommitRows,
	issuanceRetirementControlKind,
	issuanceRetirementImage,
	issuanceRetirementPreparationWithPlanRewrite,
	type IssuanceRetirementRows,
	issuanceRetirementTransitionPlanBefore,
	reconstructIssuanceRetirementSourceRows,
} from "../../issuance-store/src/retirement.js";

// Execute the original source/label selection prefix with controlled authenticated
// facts. This verifies recovery identity; it does not mint protocol authentication.
const raw = readFileSync(new URL("../src/internal/creator-closed-rollback-data.ts", import.meta.url), "utf8");
const tree = ts.createSourceFile("owner.ts", raw, ts.ScriptTarget.Latest, true);
function declaration(name: string): string {
	const found = tree.statements.find((node) => ts.isFunctionDeclaration(node) && node.name?.text === name);
	if (!found) throw new Error(`missing source owner ${name}`);
	return found.getText(tree);
}
const whole = declaration("installClosedRetirementSource");
const prefix = whole.slice(
	whole.indexOf("const census = record(source.census)"),
	whole.indexOf("const firstCoordinator = await acquireCoordinator()")
);
const helpers = [
	"closedRetirementBytes",
	"closedRetirementDigest",
	"closedSigningDataImage",
	"closedSigningDataRows",
	"closedRetirementSourceCarrierFields",
	"closedRetirementDecisionCarrierFields",
]
	.map(declaration)
	.join("\n");
const bindings = {
	encodeCanonical,
	decodeCanonical,
	hashDomain,
	compareBytes,
	issuanceRetirementImage,
	reconstructIssuanceRetirementSourceRows,
	CLOSED_RETIREMENT_BYTES: { maxBytes: 4194304, maxItems: 65536, maxDepth: 128 },
	requireLaw: (ok: boolean, reason: string): void => {
		if (!ok) throw new Error(reason);
	},
};
const js = ts.transpileModule(
	`${helpers}\nasync function read(source,cut) {const {input,summary,accounting}=source;
	const record=decodeCanonical; ${prefix} return {labels, issuanceImage, completedRewrite};}`,
	{
		compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext },
	}
).outputText;
interface RewriteSource {
	input: { objectId: string };
	summary: object;
	accounting: { charge(): boolean };
	census: Uint8Array;
	aheControl: object | null;
	signingRows: never[];
	floor: object;
	rows: never[];
	snapshots: never[];
	snapshotImage: object;
	journal: { image: { imageDigest: string }; canonicalRows: never[]; control: null };
	journalDetails: { collectiblePrefixes: never[] };
	signingDetails: never[];
	acquireIssuance: { readPlanBefore(): Promise<Uint8Array | null> };
	journalPhysical: object;
	journalReconstructed: boolean;
}
const read = new Function("bindings", `const {${Object.keys(bindings).join(",")}} = bindings; ${js}; return read;`)(
	bindings
) as (
	source: RewriteSource,
	cut: { epoch: number }
) => Promise<{
	labels: { throughEpoch: number; decisionDigest: string; sourceProofDigest: string };
	issuanceImage: { imageDigest: string };
	completedRewrite: unknown;
}>;

async function fixture(floorEpoch?: number): Promise<{
	source: RewriteSource;
	retry: RewriteSource;
	target: IssuanceRetirementRows;
	completed: DurableIssuanceRetirementControl;
	census(rows: IssuanceRetirementRows, control: DurableIssuanceRetirementControl): Uint8Array;
	labels: Awaited<ReturnType<typeof read>>["labels"];
	p: ReturnType<typeof issuanceRetirementPreparationWithPlanRewrite>;
	cut: { epoch: number };
	dropPlanBefore(): void;
}> {
	const scope = { objectId: "retirement-room", author: "writer" };
	const commits = Array.from({ length: 5 }, (_, sequence) => d109bCommit(scope, sequence, sequence));
	// Rows 0 and 1 are already pruned: their completed entries are the rewrite's drops. A completed
	// entry whose source the store still holds is custody and stays (578ad4ef), so a fixture whose
	// sources are all held has no plan rewrite to recover.
	const held = commits.filter((commit) => commit.authorSequence > 1);
	const rows: IssuanceRetirementRows = {
		lineages: [{ ...scope, next: 5, exhausted: false, prunedThroughAuthorSequence: 1 }],
		issued: held.map((commit) => ({ ...scope, authorSequence: commit.authorSequence, ...commit.envelope })),
		outbox: held.map((commit) => ({
			...scope,
			authorSequence: commit.authorSequence,
			digest: commit.envelope.digest,
			publishState: "published",
		})),
		plans: [
			{
				scope,
				revision: 7,
				fenceSequence: 4,
				entries: [0, 1, 2].map((sequence) => ({
					sourceSequence: sequence,
					sourceDigest: commits[sequence].envelope.digest,
					disposition: "rebase",
					replacementSequence: sequence + 1,
				})),
			},
		],
	};
	const control: DurableIssuanceRetirementControl = {
		kind: "v3-issuance-retirement-control-1",
		objectId: scope.objectId,
		incarnation: "c".repeat(64),
		revision: 0,
		sequence: 0,
		active: null,
		completed: null,
	};
	const census = (
		value: IssuanceRetirementRows,
		current: DurableIssuanceRetirementControl | null
	): Uint8Array<ArrayBufferLike> =>
		encodeCanonical({
			nativeIssuance: { rows: value, image: issuanceRetirementImage(value, scope.objectId), control: current },
		});
	const journal = { image: { imageDigest: "1".repeat(64) }, canonicalRows: [], control: null };
	let planBefore: Uint8Array | null = null;
	const source = {
		input: { objectId: scope.objectId },
		summary: {},
		accounting: { charge: (): boolean => true },
		census: census(rows, control),
		aheControl: null,
		signingRows: [],
		floor: {},
		rows: [],
		snapshots: [],
		snapshotImage: { image: {} },
		journal,
		journalDetails: { collectiblePrefixes: [] },
		signingDetails: [],
		// Rule A: the native side row holding a digest rewrite's BEFORE images.
		acquireIssuance: { readPlanBefore: (): Promise<Uint8Array<ArrayBufferLike> | null> => Promise.resolve(planBefore) },
		// An unreconstructed source observes the physical journal as its journal (8ab3c8cb).
		journalPhysical: journal,
		journalReconstructed: false,
	};
	const cut = { epoch: 3 },
		labels = (await read(source, cut)).labels;
	const p = issuanceRetirementPreparationWithPlanRewrite(
		control,
		{ ...labels, ...(floorEpoch === undefined ? {} : { floorEpoch }), protectedRecords: [] },
		rows
	);
	if (p.planRewrite === undefined) throw new Error("fixture must exercise a plan rewrite");
	const target = issuanceRetirementCommitRows(control, p, rows);
	const completed: DurableIssuanceRetirementControl = {
		...control,
		kind: issuanceRetirementControlKind(null, p),
		revision: 2,
		sequence: 1,
		completed: p,
	};
	const prepared: DurableIssuanceRetirementControl = {
		...control,
		kind: completed.kind,
		revision: 1,
		sequence: 1,
		active: { sequence: 1, preparation: p },
	};
	planBefore = issuanceRetirementTransitionPlanBefore(prepared, completed, rows) ?? null;
	const retry = { ...source, census: census(target, completed), aheControl: { active: null, completed: labels } };
	return {
		source,
		retry,
		target,
		completed,
		census,
		labels,
		p,
		cut,
		dropPlanBefore: (): void => {
			planBefore = null;
		},
	};
}

describe.each([
	["legacy byte rewrite", undefined],
	["control-2 digest rewrite", 3],
] as const)("issuance rewrite source recovery (%s)", (_name, floorEpoch) => {
	it("reconstructs the exact old source only for a matching whole-source retry", async () => {
		const f = await fixture(floorEpoch);
		// The rewrite drops the pruned sources' completed entries and keeps the held one (custody).
		expect(f.target.plans[0].entries.map((entry) => entry.sourceSequence)).toEqual([2]);
		expect(expectPresent(f.p.planRewrite).sourceImageDigest).not.toBe(expectPresent(f.p.planRewrite).targetImageDigest);
		expect(expectPresent(f.p.planRewrite).kind).toBe(
			floorEpoch === undefined ? "v3-issuance-retirement-plan-rewrite-1" : "v3-issuance-retirement-plan-rewrite-2"
		);
		expect(await read(f.retry, f.cut)).toMatchObject({
			labels: f.labels,
			completedRewrite: f.p,
			issuanceImage: { imageDigest: expectPresent(f.p.planRewrite).sourceImageDigest },
		});
		expect(
			(await read({ ...f.retry, aheControl: { active: { preparation: f.labels }, completed: null } }, f.cut)).labels
		).toEqual(f.labels);
		if (floorEpoch !== undefined) {
			// The digest form cannot reconstruct without its side row.
			f.dropPlanBefore();
			await expect(read(f.retry, f.cut)).rejects.toThrow("plan before is unavailable");
		}
	});
	it("uses fresh native rows after global completion when another owner's source changes", async () => {
		const f = await fixture(floorEpoch);
		for (const change of [
			{ journal: { ...f.retry.journal, image: { imageDigest: "2".repeat(64) } } },
			{ snapshotImage: { image: { changed: true } } },
			{ floor: { changed: true } },
		]) {
			const fresh = { ...f.retry, ...change },
				result = await read(fresh, f.cut);
			expect(result.completedRewrite).toBeUndefined();
			expect(result.issuanceImage.imageDigest).toBe(expectPresent(f.p.planRewrite).targetImageDigest);
			expect(result.labels).toEqual((await read({ ...fresh, aheControl: null }, f.cut)).labels);
			expect(result.labels).not.toEqual(f.labels);
		}
	});
	it("refuses source or target drift while the global intent remains active", async () => {
		const f = await fixture(floorEpoch),
			active = { ...f.retry, aheControl: { active: { preparation: f.labels }, completed: null } };
		await expect(
			read({ ...active, journal: { ...active.journal, image: { imageDigest: "2".repeat(64) } } }, f.cut)
		).rejects.toThrow("floor-stale");
		const changed = { ...f.target, plans: [{ ...f.target.plans[0], revision: f.target.plans[0].revision + 1 }] };
		await expect(read({ ...active, census: f.census(changed, f.completed) }, f.cut)).rejects.toThrow("floor-stale");
	});
});
