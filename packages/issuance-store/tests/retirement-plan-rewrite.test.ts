import { decodeCanonical, encodeCanonical, hashDomain } from "@ts-drp/canonical";
import { describe, expect, it } from "vitest";

import { d109bCommit, d109bIssue } from "../../../tests/fixtures/phase-6b/issuance-retention-contract.js";
import { createEphemeralDurableIssuanceStore } from "../src/conformance.js";
import { assertSettlementPlanProgressTransition, cloneSettlementPlan, copySettlementPlan } from "../src/contract.js";
import {
	assertIssuanceRetirementPreparationRows,
	closeIssuanceRetirementProtectedRecords,
	decodeIssuanceRetirementControl,
	type DurableIssuanceRetirementControl,
	type DurableIssuanceRetirementPreparation,
	encodeIssuanceRetirementControl,
	issuanceRetirementCommitRows,
	issuanceRetirementImage,
	issuanceRetirementPlanRewriteResourceForSizing,
	issuanceRetirementPreparationWithPlanRewrite,
	type IssuanceRetirementRows,
	issuanceRetirementTransitionRows,
	reconstructIssuanceRetirementSourceRows,
	settlementPlanPermitsAuthenticatedPruning,
} from "../src/retirement.js";
import type { SettlementPlan } from "../src/types.js";

function requireFixture<T>(value: T | undefined | null): T {
	if (value == null) throw new Error("Missing test fixture");
	return value;
}

function requireSettlementPlan(...args: Parameters<typeof copySettlementPlan>): SettlementPlan {
	return requireFixture(copySettlementPlan(...args));
}

const scope = { objectId: "retirement-room", author: "writer" };
const control: DurableIssuanceRetirementControl = {
	kind: "v3-issuance-retirement-control-1",
	objectId: scope.objectId,
	incarnation: "c".repeat(64),
	revision: 0,
	sequence: 0,
	active: null,
	completed: null,
};
const labels = { decisionDigest: "a".repeat(64), sourceProofDigest: "b".repeat(64), throughEpoch: 3 };
function fixture(): IssuanceRetirementRows {
	const commits = Array.from({ length: 5 }, (_, sequence) => d109bCommit(scope, sequence, sequence));
	return {
		lineages: [{ ...scope, next: 5, exhausted: false, prunedThroughAuthorSequence: null }],
		issued: commits.map((commit) => ({ ...scope, authorSequence: commit.authorSequence, ...commit.envelope })),
		outbox: commits.map((commit) => ({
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
}
/** The authenticated prefix pruner's effect: rows through `through` are gone. A completed
 * entry is custody while its source is held, so only these entries are rewrite candidates. */
function pruneThrough(rows: IssuanceRetirementRows, through: number): IssuanceRetirementRows {
	return {
		...rows,
		lineages: rows.lineages.map((lineage) => ({ ...lineage, prunedThroughAuthorSequence: through })),
		issued: rows.issued.filter((row) => row.authorSequence > through),
		outbox: rows.outbox.filter((row) => row.authorSequence > through),
	};
}
function hole(
	rows: IssuanceRetirementRows,
	sequence: number
): { author: string; authorSequence: number; digest: string } {
	const row = requireFixture(rows.issued.find((value) => value.authorSequence === sequence));
	return { author: scope.author, authorSequence: sequence, digest: Buffer.from(row.digest).toString("hex") };
}
function prepare(rows: IssuanceRetirementRows, sequences: number[]): DurableIssuanceRetirementPreparation {
	const protectedRecords = closeIssuanceRetirementProtectedRecords({
		control,
		rows,
		throughEpoch: labels.throughEpoch,
		protectedRecords: sequences.map((sequence) => hole(rows, sequence)),
	});
	return issuanceRetirementPreparationWithPlanRewrite(control, { ...labels, protectedRecords }, rows);
}

describe("native retirement plan law", () => {
	it.each([
		{ protected: [0], pruned: -1, retained: [0, 1, 2] },
		// Retired sources the store still holds keep their completed entries (custody).
		{ protected: [1], pruned: -1, retained: [0, 1, 2] },
		{ protected: [3], pruned: -1, retained: [0, 1, 2] },
		{ protected: [], pruned: -1, retained: [0, 1, 2] },
		{ protected: [1], pruned: 0, retained: [1, 2] },
		{ protected: [2], pruned: 1, retained: [2] },
		{ protected: [3], pruned: 2, retained: [] },
		{ protected: [], pruned: 2, retained: [] },
	])(
		"commits exactly the surviving plan consumers for $protected with the prefix pruned through $pruned",
		({ protected: protectedSequences, pruned, retained }) => {
			const held = decodeCanonical(encodeCanonical(fixture())) as IssuanceRetirementRows;
			const rows = pruned < 0 ? held : pruneThrough(held, pruned);
			const originalBytes = encodeCanonical(rows),
				p = prepare(rows, protectedSequences);
			const prepared = decodeIssuanceRetirementControl(
				encodeIssuanceRetirementControl({
					...control,
					revision: 1,
					sequence: 1,
					active: { sequence: 1, preparation: p },
				})
			);
			const completed = { ...prepared, revision: 2, active: null, completed: p };
			const target = issuanceRetirementTransitionRows(prepared, completed, rows);
			expect(target).toEqual({
				...rows,
				plans: [
					{
						...rows.plans[0],
						revision: retained.length === 3 ? 7 : 8,
						entries: retained.map((sequence) => rows.plans[0].entries[sequence]),
					},
				],
			});
			expect(encodeCanonical(rows)).toEqual(originalBytes);
			expect(reconstructIssuanceRetirementSourceRows(completed, p, target)).toEqual(rows);
			// Metadata preparation and abort do not perform the plan rewrite.
			expect(issuanceRetirementTransitionRows(control, prepared, rows)).toBe(rows);
			expect(issuanceRetirementTransitionRows(prepared, { ...prepared, active: null }, rows)).toBe(rows);
		}
	);
	it("refuses corrupted native rows before returning any transition target", () => {
		const rows = pruneThrough(fixture(), 0),
			p = prepare(rows, [2]);
		const prepared = { ...control, revision: 1, sequence: 1, active: { sequence: 1, preparation: p } };
		const completed = { ...prepared, revision: 2, active: null, completed: p };
		const corruptions: IssuanceRetirementRows[] = [
			{
				...rows,
				outbox: rows.outbox.map((row) => (row.authorSequence === 1 ? { ...row, publishState: "pending" } : row)),
			},
			{ ...rows, issued: rows.issued.filter((row) => row.authorSequence !== 1) },
			{
				...rows,
				issued: rows.issued.map((row) =>
					row.authorSequence === 1
						? { ...row, canonicalPreimageBytes: encodeCanonical({ unexpected: "not-an-issued-vertex" }) }
						: row
				),
			},
			{
				...rows,
				plans: [
					{
						...rows.plans[0],
						entries: rows.plans[0].entries.map((entry) =>
							entry.sourceSequence === 1 ? { ...entry, sourceDigest: new Uint8Array(32).fill(17) } : entry
						),
					},
				],
			},
			{
				...rows,
				plans: [
					{
						...rows.plans[0],
						entries: rows.plans[0].entries.map((entry) =>
							entry.sourceSequence === 2 ? { ...entry, replacementSequence: 99 } : entry
						),
					},
				],
			},
		];
		for (const corrupted of corruptions) {
			const before = encodeCanonical(corrupted);
			expect(() => issuanceRetirementTransitionRows(prepared, completed, corrupted)).toThrow();
			expect(encodeCanonical(corrupted)).toEqual(before);
		}
		const substituted = { ...p, planRewrite: { ...requireFixture(p.planRewrite), targetImageDigest: "d".repeat(64) } };
		expect(() =>
			issuanceRetirementTransitionRows(
				{ ...prepared, active: { sequence: 1, preparation: substituted } },
				{ ...completed, completed: substituted },
				rows
			)
		).toThrow("rewrite differs");
	});
	it("retains shared source proof through its last consumer and rejects substituted or orphaned references", () => {
		const original = fixture();
		const contexts = [0, 1].map((source) => {
			const bytes = encodeCanonical({ source });
			return { digest: hashDomain("ts-drp/settlement-source-context/v1", bytes), exactCanonicalContextBytes: bytes };
		});
		const plan = {
			...original.plans[0],
			sourceContexts: [...contexts].sort((a, b) => Buffer.compare(a.digest, b.digest)),
			entries: original.plans[0].entries.map((entry, index) => ({
				...entry,
				sourceContextDigest: contexts[index === 2 ? 1 : 0].digest,
			})),
		};
		const rows = { ...original, plans: [plan] };
		const copied = requireSettlementPlan(plan, scope);
		expect(copied).toEqual(plan);
		expect(requireFixture(copied.sourceContexts)[0].exactCanonicalContextBytes).not.toBe(
			plan.sourceContexts[0].exactCanonicalContextBytes
		);
		// Held sources keep their completed entries and contexts (custody); pruned ones release them.
		const custody = issuanceRetirementCommitRows(control, prepare(rows, []), rows).plans[0];
		expect(custody).toBe(plan);
		const partialRows = pruneThrough(rows, 1);
		const partial = issuanceRetirementCommitRows(control, prepare(partialRows, [2]), partialRows).plans[0];
		expect(partial.entries.map((entry) => entry.sourceSequence)).toEqual([2]);
		expect(partial.sourceContexts).toEqual([contexts[1]]);
		const completeRows = pruneThrough(rows, 2);
		const complete = issuanceRetirementCommitRows(control, prepare(completeRows, []), completeRows).plans[0];
		expect(complete.entries).toEqual([]);
		expect(complete.sourceContexts).toBeUndefined();
		const heldRows = {
			...rows,
			plans: [
				{
					...plan,
					entries: plan.entries.map((entry, index) =>
						index === 0 ? { ...entry, disposition: "manual-review" as const, replacementSequence: null } : entry
					),
				},
			],
		};
		const held = issuanceRetirementCommitRows(control, prepare(heldRows, []), heldRows).plans[0];
		// The open review is retained; the completed siblings are custody of their held sources.
		expect(held.entries.map((entry) => entry.sourceSequence)).toEqual([0, 1, 2]);
		expect(held.sourceContexts).toEqual(plan.sourceContexts);
		expect(copySettlementPlan({ ...plan, sourceContexts: [contexts[0]] }, scope)).toBeUndefined();
		expect(
			copySettlementPlan({ ...plan, sourceContexts: [...plan.sourceContexts, plan.sourceContexts[0]] }, scope)
		).toBeUndefined();
		expect(
			copySettlementPlan(
				{
					...plan,
					sourceContexts: plan.sourceContexts.map((context) => ({
						...context,
						exactCanonicalContextBytes: encodeCanonical({ source: "swapped" }),
					})),
				},
				scope
			)
		).toBeUndefined();
		const unbound = {
			...plan,
			entries: plan.entries.map(({ sourceContextDigest: _source, ...entry }) => entry),
			sourceContexts: undefined,
		};
		expect(() => assertSettlementPlanProgressTransition(plan, unbound)).toThrow("retained source changed");
	});
	it("admits a source resolution only as signed completion or signed expiry, one way from unresolved work", () => {
		const original = fixture();
		const [source, proof, other] = [0, 1, 2].map((marker) => {
			const bytes = encodeCanonical({ marker });
			return { digest: hashDomain("ts-drp/settlement-source-context/v1", bytes), exactCanonicalContextBytes: bytes };
		});
		const reviewed = {
			...original.plans[0].entries[0],
			disposition: "manual-review" as const,
			replacementSequence: null,
			sourceContextDigest: source.digest,
		};
		const prior = requireSettlementPlan({ ...original.plans[0], entries: [reviewed], sourceContexts: [source] }, scope);
		expect(prior).toBeDefined();
		const resolved = (
			disposition: "committed" | "expire" | "manual-review",
			extra: Record<string, unknown> = {}
		): SettlementPlan => ({
			...prior,
			revision: prior.revision + 1,
			entries: [{ ...reviewed, disposition, sourceResolutionDigest: proof.digest, ...extra }],
			sourceContexts: [source, proof].sort((a, b) => Buffer.compare(a.digest, b.digest)),
		});
		const committed = requireSettlementPlan(resolved("committed"), scope);
		expect(committed).toBeDefined();
		expect(() => assertSettlementPlanProgressTransition(prior, committed)).not.toThrow();
		// Signed local-author expiry is the second (and only other) resolution kind.
		// Authentication of the resolution bytes belongs to the native reopen verifier.
		const expired = requireSettlementPlan(resolved("expire"), scope);
		expect(expired).toBeDefined();
		expect(() => assertSettlementPlanProgressTransition(prior, expired)).not.toThrow();
		// Terminal in both directions (Q7): no expire<->committed or resolution swap.
		expect(() =>
			assertSettlementPlanProgressTransition(expired, { ...committed, revision: expired.revision + 1 })
		).toThrow("retained source changed");
		expect(() =>
			assertSettlementPlanProgressTransition(committed, { ...expired, revision: committed.revision + 1 })
		).toThrow("retained source changed");
		const swapped = {
			...expired,
			revision: expired.revision + 1,
			entries: [{ ...expired.entries[0], sourceResolutionDigest: other.digest }],
			sourceContexts: [source, other].sort((a, b) => Buffer.compare(a.digest, b.digest)),
		};
		expect(() => assertSettlementPlanProgressTransition(expired, swapped)).toThrow("retained source changed");
		// Only exact unresolved shapes carry a resolution.
		expect(copySettlementPlan(resolved("manual-review"), scope)).toBeUndefined();
		expect(copySettlementPlan(resolved("expire", { replacementSequence: 3 }), scope)).toBeUndefined();
		const { sourceContextDigest: _context, ...contextless } = reviewed;
		expect(
			copySettlementPlan(
				{
					...prior,
					entries: [{ ...contextless, disposition: "expire", sourceResolutionDigest: proof.digest }],
					sourceContexts: [proof],
				},
				scope
			)
		).toBeUndefined();
		// An unresolved expiry (a retained fence) never gains a resolution later.
		const fence = requireSettlementPlan({ ...prior, entries: [{ ...reviewed, disposition: "expire" }] }, scope);
		expect(() => assertSettlementPlanProgressTransition(fence, { ...expired, revision: fence.revision + 1 })).toThrow(
			"retained source changed"
		);
	});
	it("admits a frontier resolution only as a signed expiry arriving with its resolution, never changed after", () => {
		const original = fixture();
		const [source, proof] = [0, 1].map((marker) => {
			const bytes = encodeCanonical({ frontier: marker });
			return { digest: hashDomain("ts-drp/settlement-source-context/v1", bytes), exactCanonicalContextBytes: bytes };
		});
		const reviewed = {
			...original.plans[0].entries[0],
			disposition: "manual-review" as const,
			replacementSequence: null,
			sourceContextDigest: source.digest,
		};
		const prior = requireSettlementPlan({ ...original.plans[0], entries: [reviewed], sourceContexts: [source] }, scope);
		const resolved = (entry: Record<string, unknown>): SettlementPlan => ({
			...prior,
			revision: prior.revision + 1,
			entries: [{ ...reviewed, ...entry }],
			sourceContexts: [source, proof].sort((a, b) => Buffer.compare(a.digest, b.digest)),
		});
		const frontier = requireSettlementPlan(
			resolved({ disposition: "expire", sourceResolutionDigest: proof.digest, sourceResolutionKind: "frontier" }),
			scope
		);
		expect(frontier.entries[0].sourceResolutionKind).toBe("frontier");
		expect(() => assertSettlementPlanProgressTransition(prior, frontier)).not.toThrow();
		// Only a frontier expiry with its resolution.
		expect(
			copySettlementPlan(
				resolved({ disposition: "expire", sourceResolutionDigest: proof.digest, sourceResolutionKind: "other" }),
				scope
			)
		).toBeUndefined();
		expect(
			copySettlementPlan(
				resolved({ disposition: "committed", sourceResolutionDigest: proof.digest, sourceResolutionKind: "frontier" }),
				scope
			)
		).toBeUndefined();
		expect(
			copySettlementPlan(resolved({ disposition: "expire", sourceResolutionKind: "frontier" }), scope)
		).toBeUndefined();
		expect(
			copySettlementPlan(resolved({ disposition: "manual-review", sourceResolutionKind: "frontier" }), scope)
		).toBeUndefined();
		// The kind never appears, disappears or is added after its resolution.
		const plain = requireSettlementPlan(
			resolved({ disposition: "expire", sourceResolutionDigest: proof.digest }),
			scope
		);
		expect(() => assertSettlementPlanProgressTransition(plain, { ...frontier, revision: plain.revision + 1 })).toThrow(
			"retained source changed"
		);
		expect(() =>
			assertSettlementPlanProgressTransition(frontier, { ...plain, revision: frontier.revision + 1 })
		).toThrow("retained source changed");
		expect(cloneSettlementPlan(frontier).entries[0].sourceResolutionKind).toBe("frontier");
	});
	it("lets a frontier resolution follow publication while a local-author expiry stays exclusive", async () => {
		const store = createEphemeralDurableIssuanceStore();
		const commits = [await d109bIssue(store, scope, 0, true), await d109bIssue(store, scope, 1, true)];
		const [source, expiry] = [0, 1].map((marker) => {
			const bytes = encodeCanonical({ frontierExclusive: marker });
			return { digest: hashDomain("ts-drp/settlement-source-context/v1", bytes), exactCanonicalContextBytes: bytes };
		});
		const reviewed = (sequence: number): SettlementPlan["entries"][number] => ({
			sourceSequence: sequence,
			sourceDigest: commits[sequence].envelope.digest,
			sourceContextDigest: source.digest,
			disposition: "manual-review" as const,
			replacementSequence: null,
		});
		const prior = {
			scope,
			revision: 0,
			fenceSequence: null,
			entries: [reviewed(0), reviewed(1)],
			sourceContexts: [source],
		};
		await store.transactWriteSettlementPlan({ scope, expectedRevision: null, plan: prior });
		const expire = (sequence: number, kind: boolean): SettlementPlan => ({
			...prior,
			revision: 1,
			entries: prior.entries.map((entry) =>
				entry.sourceSequence !== sequence
					? entry
					: {
							...entry,
							disposition: "expire" as const,
							sourceResolutionDigest: expiry.digest,
							...(kind ? { sourceResolutionKind: "frontier" as const } : {}),
						}
			),
			sourceContexts: [source, expiry].sort((a, b) => Buffer.compare(a.digest, b.digest)),
		});
		await expect(
			store.transactWriteSettlementPlan({ scope, expectedRevision: 0, plan: expire(1, false) })
		).rejects.toThrow("expiry and publication are exclusive");
		await store.transactWriteSettlementPlan({ scope, expectedRevision: 0, plan: expire(1, true) });
		expect((await store.readSettlementPlan(scope))?.entries[1]?.sourceResolutionKind).toBe("frontier");
	});
	it("retires a pending source only under an authenticated expiry and keeps an unresolved one protected", () => {
		const original = fixture();
		const [source, proof] = [0, 1].map((marker) => {
			const bytes = encodeCanonical({ marker });
			return { digest: hashDomain("ts-drp/settlement-source-context/v1", bytes), exactCanonicalContextBytes: bytes };
		});
		const outbox = original.outbox.map((row) =>
			row.authorSequence === 0 ? { ...row, publishState: "pending" as const } : row
		);
		const entry = {
			sourceSequence: 0,
			sourceDigest: original.issued[0].digest,
			sourceContextDigest: source.digest,
			replacementSequence: null,
		};
		const contexts = [source, proof].sort((a, b) => Buffer.compare(a.digest, b.digest));
		const expired: IssuanceRetirementRows = {
			...original,
			outbox,
			plans: [
				{
					scope,
					revision: 1,
					fenceSequence: null,
					entries: [{ ...entry, disposition: "expire", sourceResolutionDigest: proof.digest }],
					sourceContexts: contexts,
				},
			],
		};
		const p = prepare(expired, []);
		expect(p.protectedRecords).toEqual([]);
		expect(() => assertIssuanceRetirementPreparationRows(control, p, expired)).not.toThrow();
		// Without a retained resolution the same pending source stays protected.
		const unresolved: IssuanceRetirementRows = {
			...expired,
			plans: [
				{
					scope,
					revision: 1,
					fenceSequence: null,
					entries: [{ ...entry, disposition: "expire" }],
					sourceContexts: [source],
				},
			],
		};
		const held = prepare(unresolved, []);
		expect(held.protectedRecords.map((value) => value.authorSequence)).toEqual([0]);
		expect(() => assertIssuanceRetirementPreparationRows(control, held, unresolved)).not.toThrow();
		// A committed resolution does not excuse a still-pending pair: completion
		// publishes through the original CAS before its source may retire.
		const committedPending: IssuanceRetirementRows = {
			...expired,
			plans: [{ ...expired.plans[0], entries: [{ ...expired.plans[0].entries[0], disposition: "committed" }] }],
		};
		expect(() =>
			assertIssuanceRetirementPreparationRows(control, prepare(committedPending, []), committedPending)
		).toThrow("pending publication is unprotected");
	});
	// The pending-release law (issuanceRowHasAuthenticatedRelease) accepts a replaced-source resolution
	// (design (b)). It is structural: the chain end (committed for kind "replacement") is the native census's
	// proof (proveReplacementLink + replacementCommittedResolution, refused otherwise on every install). Here:
	// a pending replaced source of a fenceless plan is protected unless its entry carries the resolution, and
	// a preparation that drops it without one is refused.
	it("retires a pending replaced source only under its replaced-source resolution", () => {
		const original = fixture();
		const completion = ((): { digest: Uint8Array; exactCanonicalContextBytes: Uint8Array } => {
			const bytes = encodeCanonical({ replacementCompletion: 1 });
			return { digest: hashDomain("ts-drp/settlement-source-context/v1", bytes), exactCanonicalContextBytes: bytes };
		})();
		const outbox = original.outbox.map((row) =>
			row.authorSequence === 0 ? { ...row, publishState: "pending" as const } : row
		);
		const source = {
			sourceSequence: 0,
			sourceDigest: original.issued[0].digest,
			disposition: "rebase" as const,
			replacementSequence: 1,
		};
		const replacement = {
			sourceSequence: 1,
			sourceDigest: original.issued[1].digest,
			disposition: "committed" as const,
			replacementSequence: null,
			sourceContextDigest: completion.digest,
			sourceResolutionDigest: completion.digest,
		};
		const rows = (entry: typeof source & Record<string, unknown>): IssuanceRetirementRows => ({
			...original,
			outbox,
			plans: [{ scope, revision: 1, fenceSequence: null, entries: [entry, replacement], sourceContexts: [completion] }],
		});
		for (const kind of ["replacement", "frontier"] as const) {
			const resolved = rows({
				...source,
				sourceResolutionDigest: completion.digest,
				sourceResolutionKind: kind,
				sourceResolutionScope: "replaced-source",
			});
			const p = prepare(resolved, []);
			expect(
				p.protectedRecords.map((value) => value.authorSequence),
				kind
			).not.toContain(0);
			expect(() => assertIssuanceRetirementPreparationRows(control, p, resolved), kind).not.toThrow();
		}
		// Unresolved: protected; a preparation that leaves it out is refused.
		const unresolved = rows(source);
		expect(prepare(unresolved, []).protectedRecords.map((value) => value.authorSequence)).toContain(0);
		const dropped = issuanceRetirementPreparationWithPlanRewrite(
			control,
			{ ...labels, protectedRecords: [] },
			unresolved
		);
		// (the protected-record closure refuses it first; the pending law stands behind it)
		expect(() => assertIssuanceRetirementPreparationRows(control, dropped, unresolved)).toThrow(
			"issuance retirement protected records"
		);
	});
	it("permits fence-less pruning only when every entry is an authenticated terminal resolution", () => {
		const digest = (marker: number): Uint8Array<ArrayBufferLike> =>
			hashDomain("ts-drp/settlement-source-context/v1", encodeCanonical({ marker }));
		const terminal = (disposition: "committed" | "expire", sequence: number): SettlementPlan["entries"][number] => ({
			sourceSequence: sequence,
			sourceDigest: digest(100 + sequence),
			sourceContextDigest: digest(sequence),
			sourceResolutionDigest: digest(50 + sequence),
			disposition,
			replacementSequence: null,
		});
		type Entries = NonNullable<Parameters<typeof settlementPlanPermitsAuthenticatedPruning>[0]>["entries"];
		const permits = (fenceSequence: number | null, entries: Entries): boolean =>
			settlementPlanPermitsAuthenticatedPruning({ fenceSequence, entries });
		// A fully removed author has no Writer grant and therefore no FENCE.
		expect(permits(null, [terminal("committed", 0)])).toBe(true);
		expect(permits(null, [terminal("committed", 0), terminal("expire", 1)])).toBe(true);
		expect(permits(null, [terminal("expire", 0)])).toBe(true);
		// Negatives: an unauthenticated terminal, an open review, or replacement work
		// still needs the mandatory fence (or is never prunable).
		const { sourceResolutionDigest: _r, ...unresolvedExpire } = terminal("expire", 2);
		const { sourceResolutionDigest: _c, ...unresolvedCommit } = terminal("committed", 3);
		const { sourceContextDigest: _x, ...contextless } = terminal("committed", 4);
		expect(permits(null, [terminal("committed", 0), unresolvedExpire])).toBe(false);
		expect(permits(null, [unresolvedCommit])).toBe(false);
		expect(permits(null, [contextless])).toBe(false);
		expect(
			permits(null, [terminal("committed", 0), { ...terminal("committed", 5), disposition: "manual-review" }])
		).toBe(false);
		expect(
			permits(null, [
				terminal("committed", 0),
				{ ...terminal("committed", 6), disposition: "rebase", replacementSequence: 9 },
			])
		).toBe(false);
		expect(permits(null, [])).toBe(false);
		expect(settlementPlanPermitsAuthenticatedPruning(null)).toBe(false);
		// The fenced rule is unchanged.
		expect(permits(4, [unresolvedExpire, unresolvedCommit])).toBe(true);
		expect(permits(4, [{ ...terminal("committed", 5), disposition: "manual-review" }])).toBe(false);
		expect(permits(4, [])).toBe(true);
	});
	it("closes retained replacement chains to a fixed point", () => {
		const rows = fixture(),
			p = prepare(rows, [0]);
		expect(p.protectedRecords.map((value) => value.authorSequence)).toEqual([0, 1, 2, 3]);
		expect(p.planRewrite).toBeUndefined();
		expect(() =>
			assertIssuanceRetirementPreparationRows(control, { ...labels, protectedRecords: [hole(rows, 0)] }, rows)
		).toThrow("not dependency closed");
	});
	it("keeps retired held sources' completed entries without a rewrite", () => {
		const rows = fixture(),
			p = prepare(rows, [1]);
		expect(p.protectedRecords.map((value) => value.authorSequence)).toEqual([1, 2, 3]);
		// Source 0 retires, but the store still holds it: its entry is custody, not a dependency.
		expect(p.planRewrite).toBeUndefined();
		assertIssuanceRetirementPreparationRows(control, p, rows);
		expect(issuanceRetirementCommitRows(control, p, rows)).toEqual(rows);
	});
	it("drops only pruned sources and reconstructs the exact original image", () => {
		const rows = pruneThrough(fixture(), 0),
			p = prepare(rows, [1]);
		expect(p.protectedRecords.map((value) => value.authorSequence)).toEqual([1, 2, 3]);
		expect(p.planRewrite?.plans).toHaveLength(1);
		// This legacy byte form is only resumed, never newly prepared; the forecast sizes the digest form
		// a new (floored) preparation writes.
		const floored = issuanceRetirementPreparationWithPlanRewrite(
			control,
			{ ...labels, floorEpoch: labels.throughEpoch, protectedRecords: p.protectedRecords },
			rows
		);
		expect(floored.planRewrite?.kind).toBe("v3-issuance-retirement-plan-rewrite-2");
		expect(encodeCanonical(floored.planRewrite).byteLength).toBeLessThanOrEqual(
			requireFixture(issuanceRetirementPlanRewriteResourceForSizing(rows.plans)).byteLength
		);
		assertIssuanceRetirementPreparationRows(control, p, rows);
		const target = issuanceRetirementCommitRows(control, p, rows);
		expect(target.plans[0].entries.map((entry) => entry.sourceSequence)).toEqual([1, 2]);
		expect(target.plans[0].revision).toBe(8);
		expect(target.plans[0].fenceSequence).toBe(4);
		const completed = { ...control, revision: 2, sequence: 1, completed: p };
		expect(reconstructIssuanceRetirementSourceRows(completed, p, target)).toEqual(rows);
		expect(issuanceRetirementImage(target, scope.objectId).imageDigest).toBe(
			requireFixture(p.planRewrite).targetImageDigest
		);
		expect(decodeIssuanceRetirementControl(encodeIssuanceRetirementControl(completed))).toEqual(completed);
	});
	it("rejects missing, substituted and independently changed rewrite evidence", () => {
		const rows = pruneThrough(fixture(), 0),
			p = prepare(rows, [1]);
		expect(() =>
			assertIssuanceRetirementPreparationRows(control, { ...labels, protectedRecords: p.protectedRecords }, rows)
		).toThrow("rewrite differs");
		const rewrite = requireFixture(p.planRewrite);
		if (rewrite.kind !== "v3-issuance-retirement-plan-rewrite-1") throw new Error("Expected embedded plan bytes");
		const after = decodeCanonical(rewrite.plans[0].after) as Record<string, unknown>;
		const substituted = {
			...p,
			planRewrite: {
				...rewrite,
				plans: [{ before: rewrite.plans[0].before, after: encodeCanonical({ ...after, entries: [] }) }],
			},
		};
		expect(() => assertIssuanceRetirementPreparationRows(control, substituted, rows)).toThrow("rewrite differs");
		const target = issuanceRetirementCommitRows(control, p, rows);
		const changed = { ...target, plans: [{ ...target.plans[0], revision: 9 }] };
		expect(() => reconstructIssuanceRetirementSourceRows({ ...control, completed: p }, p, changed)).toThrow(
			"target changed"
		);
		expect(() =>
			assertIssuanceRetirementPreparationRows(
				control,
				{ ...p, protectedRecords: [{ ...p.protectedRecords[0], digest: "d".repeat(64) }] },
				rows
			)
		).toThrow();
	});
	it("keeps unresolved reviews and refuses permanent-hole resurrection", () => {
		const original = fixture();
		const rows: IssuanceRetirementRows = {
			...original,
			plans: [
				{
					...original.plans[0],
					entries: [
						{ ...original.plans[0].entries[0], disposition: "manual-review", replacementSequence: null },
						...original.plans[0].entries.slice(1),
					],
				},
			],
		};
		const p = prepare(rows, []);
		expect(p.protectedRecords.map((value) => value.authorSequence)).toEqual([0]);
		const retired: DurableIssuanceRetirementControl = { ...control, completed: { ...labels, protectedRecords: [] } };
		expect(() =>
			closeIssuanceRetirementProtectedRecords({ control: retired, rows, throughEpoch: 3, protectedRecords: [] })
		).toThrow("permanently retired");
	});
	it("retains the exact native source while a portable replacement consumes it", () => {
		const original = fixture(),
			target = original.issued[3],
			source = original.issued[2];
		const row = {
			...target,
			canonicalPreimageBytes: encodeCanonical({
				...(decodeCanonical(target.canonicalPreimageBytes) as object),
				settlementSource: {
					sourceObjectId: scope.objectId,
					sourceAuthor: scope.author,
					sourceSequence: 2,
					sourceDigest: Buffer.from(source.digest).toString("hex"),
				},
			}),
		};
		const rows = { ...original, issued: original.issued.map((value) => (value === target ? row : value)) };
		expect(prepare(rows, [3]).protectedRecords.map((value) => value.authorSequence)).toEqual([2, 3]);
	});
	it("releases a 32-replacement portable dependency chain when its endpoint no longer needs replay", () => {
		const last = 32,
			fence = last + 1;
		const commits = Array.from({ length: fence + 1 }, (_, sequence) => d109bCommit(scope, sequence, sequence));
		const issued = commits.map((commit, sequence) => ({
			...scope,
			authorSequence: sequence,
			...commit.envelope,
			...(sequence > 0 && sequence <= last
				? {
						canonicalPreimageBytes: encodeCanonical({
							...(decodeCanonical(commit.envelope.canonicalPreimageBytes) as object),
							settlementSource: {
								sourceObjectId: scope.objectId,
								sourceAuthor: scope.author,
								sourceSequence: sequence - 1,
								sourceDigest: Buffer.from(commits[sequence - 1].envelope.digest).toString("hex"),
							},
						}),
					}
				: {}),
		}));
		const rows: IssuanceRetirementRows = {
			lineages: [{ ...scope, next: fence + 1, exhausted: false, prunedThroughAuthorSequence: null }],
			issued,
			outbox: issued.map((row) => ({
				...scope,
				authorSequence: row.authorSequence,
				digest: row.digest,
				publishState: "published",
			})),
			plans: [
				{
					scope,
					revision: 9,
					fenceSequence: fence,
					entries: Array.from({ length: last }, (_, sequence) => ({
						sourceSequence: sequence,
						sourceDigest: issued[sequence].digest,
						disposition: "rebase",
						replacementSequence: sequence + 1,
					})),
				},
			],
		};
		const pending = closeIssuanceRetirementProtectedRecords({
			control,
			rows,
			throughEpoch: last,
			protectedRecords: [hole(rows, last)],
		});
		expect(pending).toHaveLength(last + 1);
		// The signed census/replay owner supplies the endpoint's terminal disposition.
		// This law test establishes release after that fact, not eventual delivery of it.
		const completed = closeIssuanceRetirementProtectedRecords({
			control,
			rows,
			throughEpoch: last,
			protectedRecords: [],
		});
		expect(completed).toEqual([]);
		const p = issuanceRetirementPreparationWithPlanRewrite(
			control,
			{ ...labels, throughEpoch: last, protectedRecords: completed },
			rows
		);
		assertIssuanceRetirementPreparationRows(control, p, rows);
		// Every link is custody while the store holds it; the prefix pruner then releases the chain.
		expect(issuanceRetirementCommitRows(control, p, rows)).toEqual(rows);
		const drained = pruneThrough(rows, last);
		const released = issuanceRetirementPreparationWithPlanRewrite(
			control,
			{
				...labels,
				throughEpoch: last,
				protectedRecords: closeIssuanceRetirementProtectedRecords({
					control,
					rows: drained,
					throughEpoch: last,
					protectedRecords: [],
				}),
			},
			drained
		);
		assertIssuanceRetirementPreparationRows(control, released, drained);
		expect(issuanceRetirementCommitRows(control, released, drained).plans[0]).toEqual({
			...rows.plans[0],
			revision: 10,
			entries: [],
		});
	});
	it("keeps external replacement custody separate from colliding local ordinals", () => {
		const original = fixture(),
			target = original.issued[1];
		for (const sequence of [0, 10]) {
			const sourceDigest = new Uint8Array(32).fill(170);
			const rows: IssuanceRetirementRows = {
				...original,
				issued: original.issued.map((row) =>
					row !== target
						? row
						: {
								...row,
								canonicalPreimageBytes: encodeCanonical({
									...(decodeCanonical(row.canonicalPreimageBytes) as object),
									settlementSource: {
										sourceObjectId: "original-room",
										sourceAuthor: scope.author,
										sourceSequence: sequence,
										sourceDigest: Buffer.from(sourceDigest).toString("hex"),
									},
								}),
							}
				),
				plans: [
					{
						...original.plans[0],
						entries: [
							{
								sourceObjectId: "original-room",
								sourceSequence: sequence,
								sourceDigest,
								disposition: "rebase",
								replacementSequence: 1,
							},
						],
					},
				],
			};
			const p = prepare(rows, [1]);
			expect(p.protectedRecords.map((value) => value.authorSequence)).toEqual([1]);
			expect(p.planRewrite).toBeUndefined();
			expect(() => assertIssuanceRetirementPreparationRows(control, p, rows)).not.toThrow();
			const swapped = {
				...rows,
				plans: [
					{
						...rows.plans[0],
						entries: [{ ...rows.plans[0].entries[0], sourceDigest: new Uint8Array(32).fill(171) }],
					},
				],
			};
			expect(() => prepare(swapped, [1])).toThrow("external source dependency is absent");
		}
	});
	it("keeps signed expiry and publication exclusive in the ephemeral conformance owner", async () => {
		const store = createEphemeralDurableIssuanceStore();
		const commits = [await d109bIssue(store, scope, 0, false), await d109bIssue(store, scope, 1, true)];
		const [source, expiry] = [0, 1].map((marker) => {
			const bytes = encodeCanonical({ exclusive: marker });
			return { digest: hashDomain("ts-drp/settlement-source-context/v1", bytes), exactCanonicalContextBytes: bytes };
		});
		const reviewed = (sequence: number): SettlementPlan["entries"][number] => ({
			sourceSequence: sequence,
			sourceDigest: commits[sequence].envelope.digest,
			sourceContextDigest: source.digest,
			disposition: "manual-review" as const,
			replacementSequence: null,
		});
		const prior = {
			scope,
			revision: 0,
			fenceSequence: null,
			entries: [reviewed(0), reviewed(1)],
			sourceContexts: [source],
		};
		await store.transactWriteSettlementPlan({ scope, expectedRevision: null, plan: prior });
		const expire = (sequence: number): SettlementPlan => ({
			...prior,
			revision: 1,
			entries: prior.entries.map((entry) =>
				entry.sourceSequence !== sequence
					? entry
					: { ...entry, disposition: "expire" as const, sourceResolutionDigest: expiry.digest }
			),
			sourceContexts: [source, expiry].sort((a, b) => Buffer.compare(a.digest, b.digest)),
		});
		await expect(store.transactWriteSettlementPlan({ scope, expectedRevision: 0, plan: expire(1) })).rejects.toThrow(
			"expiry and publication are exclusive"
		);
		await store.transactWriteSettlementPlan({ scope, expectedRevision: 0, plan: expire(0) });
		await expect(
			store.compareAndMarkOutboxPublished({ scope, authorSequence: 0, digest: commits[0].envelope.digest })
		).rejects.toThrow("expiry and publication are exclusive");
		expect((await store.readOutboxPage({ scope, limit: 1 }))[0]?.publishState).toBe("pending");
	});
});
