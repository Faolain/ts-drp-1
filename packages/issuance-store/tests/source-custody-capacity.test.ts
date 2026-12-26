import { encodeCanonical, hashDomain } from "@ts-drp/canonical";
import { describe, expect, it } from "vitest";

import { d109bCommit } from "../../../tests/fixtures/phase-6b/issuance-retention-contract.js";
import { assertSettlementPlanProgressTransition, copySettlementPlan } from "../src/contract.js";
import {
	issuanceCanonicalSettlementPlanStorageByteLength,
	issuanceOrdinaryFinishingCapacityWidths,
	type IssuanceRetirementRows,
	issuanceSourceCustodyPlanResourceForSizing,
	issuanceUnsignedPostimageWidths,
} from "../src/retirement.js";
import { SETTLEMENT_HAND_BACK_LIMITS, type SettlementPlan } from "../src/types.js";

function requireFixture<T>(value: T | undefined | null): T {
	if (value == null) throw new Error("Missing test fixture");
	return value;
}

function requireSettlementPlan(...args: Parameters<typeof copySettlementPlan>): SettlementPlan {
	return requireFixture(copySettlementPlan(...args));
}

const scope = { objectId: "source-custody-capacity", author: "writer" };
const geometry = {
	maxContextByteLength: 74_107,
	maxCompletionByteLength: 70_432,
	maxCompletionMemberByteLength: 512,
	maxExpiryByteLength: 1_024,
	maxNativeReadByteLength: 786_432,
};
const empty: IssuanceRetirementRows = { lineages: [], issued: [], outbox: [], plans: [] };
// The widest own source preimage: it bounds a reserved hand-back record's operation bytes.
const OPERATION = 512;

describe("accepted source custody numerical reserve", () => {
	it.each([1, 127, 128])("bounds a maximum context and %i exact references in the full native carrier", (count) => {
		const bytes = new Uint8Array(geometry.maxContextByteLength),
			digest = hashDomain("ts-drp/settlement-source-context/v1", bytes);
		const proof = new Uint8Array(geometry.maxCompletionByteLength + count * geometry.maxCompletionMemberByteLength),
			resolution = hashDomain("ts-drp/settlement-source-context/v1", proof);
		const plan = requireSettlementPlan(
			{
				scope,
				revision: Number.MAX_SAFE_INTEGER,
				fenceSequence: Number.MAX_SAFE_INTEGER,
				entries: Array.from({ length: count }, (_, sourceSequence) => ({
					sourceSequence,
					sourceDigest: new Uint8Array(32),
					sourceContextDigest: digest,
					sourceResolutionDigest: resolution,
					disposition: "committed",
					replacementSequence: null,
				})),
				sourceContexts: [
					{ digest, exactCanonicalContextBytes: bytes },
					{ digest: resolution, exactCanonicalContextBytes: proof },
				].sort((a, b) => Buffer.compare(a.digest, b.digest)),
			},
			scope
		);
		expect(plan).toBeDefined();
		const canonical = encodeCanonical(plan),
			resource = issuanceSourceCustodyPlanResourceForSizing(scope, null, count, geometry, OPERATION);
		expect(canonical.byteLength).toBeLessThanOrEqual(resource.byteLength);
		const native = JSON.stringify({
			kind: "canonical-settlement-plan-1",
			bytes: Buffer.from(canonical).toString("base64"),
		});
		expect(Buffer.byteLength(native)).toBe(issuanceCanonicalSettlementPlanStorageByteLength(canonical.byteLength));
		expect(Buffer.byteLength(native)).toBeLessThanOrEqual(resource.nativeStorageByteLength);
		expect(resource.nativeStorageByteLength).toBeGreaterThan(resource.byteLength);
	});
	it.each([1, 64, 128])("bounds %i sources all abandoned with maximum signed expiry resolutions", (count) => {
		const bytes = new Uint8Array(geometry.maxContextByteLength),
			digest = hashDomain("ts-drp/settlement-source-context/v1", bytes);
		const expiries = Array.from({ length: count }, (_, index) => {
			const exactCanonicalContextBytes = new Uint8Array(geometry.maxExpiryByteLength).fill(index % 251, 0, 4);
			exactCanonicalContextBytes.set(new Uint8Array(new Uint32Array([index]).buffer), 4);
			return {
				digest: hashDomain("ts-drp/settlement-source-context/v1", exactCanonicalContextBytes),
				exactCanonicalContextBytes,
			};
		});
		const plan = requireSettlementPlan(
			{
				scope,
				revision: Number.MAX_SAFE_INTEGER,
				fenceSequence: null,
				entries: expiries.map((expiry, sourceSequence) => ({
					sourceSequence,
					sourceDigest: new Uint8Array(32),
					sourceContextDigest: digest,
					sourceResolutionDigest: expiry.digest,
					disposition: "expire",
					replacementSequence: null,
				})),
				sourceContexts: [{ digest, exactCanonicalContextBytes: bytes }, ...expiries].sort((a, b) =>
					Buffer.compare(a.digest, b.digest)
				),
			},
			scope
		);
		// count + 1 contexts stays within the entries * 2 context cap.
		expect(plan).toBeDefined();
		expect(plan.sourceContexts).toHaveLength(count + 1);
		const canonical = encodeCanonical(plan),
			resource = issuanceSourceCustodyPlanResourceForSizing(scope, null, count, geometry, OPERATION);
		expect(canonical.byteLength).toBeLessThanOrEqual(resource.byteLength);
		const native = JSON.stringify({
			kind: "canonical-settlement-plan-1",
			bytes: Buffer.from(canonical).toString("base64"),
		});
		expect(Buffer.byteLength(native)).toBeLessThanOrEqual(resource.nativeStorageByteLength);
	});
	it.each([2, 64, 128])(
		"bounds %i sources resolved from the settlement frontier beside a maximum completion",
		(count) => {
			// One source committed by a maximum completion proof; every other source resolved from the
			// frontier with a maximum signed expiry. The frontier kind is charged on every potential row.
			// Rule D (issuance-image-capacity.qnt): a source ends as a completion member OR with an expiry,
			// so the completion carries the one committed member and the others their expiries.
			const bytes = new Uint8Array(geometry.maxContextByteLength),
				digest = hashDomain("ts-drp/settlement-source-context/v1", bytes);
			const proof = new Uint8Array(geometry.maxCompletionByteLength + geometry.maxCompletionMemberByteLength),
				completion = hashDomain("ts-drp/settlement-source-context/v1", proof);
			const expiries = Array.from({ length: count - 1 }, (_, index) => {
				const exactCanonicalContextBytes = new Uint8Array(geometry.maxExpiryByteLength).fill(index % 251, 0, 4);
				exactCanonicalContextBytes.set(new Uint8Array(new Uint32Array([index]).buffer), 4);
				return {
					digest: hashDomain("ts-drp/settlement-source-context/v1", exactCanonicalContextBytes),
					exactCanonicalContextBytes,
				};
			});
			const base = Number.MAX_SAFE_INTEGER - count;
			const plan = requireSettlementPlan(
				{
					scope,
					revision: Number.MAX_SAFE_INTEGER,
					fenceSequence: Number.MAX_SAFE_INTEGER,
					entries: [
						{
							sourceSequence: base,
							sourceDigest: new Uint8Array(32),
							sourceContextDigest: digest,
							sourceResolutionDigest: completion,
							disposition: "committed" as const,
							replacementSequence: null,
						},
						...expiries.map((expiry, index) => ({
							sourceSequence: base + 1 + index,
							sourceDigest: new Uint8Array(32),
							sourceContextDigest: digest,
							sourceResolutionDigest: expiry.digest,
							sourceResolutionKind: "frontier" as const,
							disposition: "expire" as const,
							replacementSequence: null,
						})),
					],
					sourceContexts: [
						{ digest, exactCanonicalContextBytes: bytes },
						{ digest: completion, exactCanonicalContextBytes: proof },
						...expiries,
					].sort((a, b) => Buffer.compare(a.digest, b.digest)),
				},
				scope
			);
			expect(plan).toBeDefined();
			expect(plan.entries.filter((entry) => entry.sourceResolutionKind === "frontier")).toHaveLength(count - 1);
			const canonical = encodeCanonical(plan),
				resource = issuanceSourceCustodyPlanResourceForSizing(scope, null, count, geometry, OPERATION);
			expect(canonical.byteLength).toBeLessThanOrEqual(resource.byteLength);
			const native = JSON.stringify({
				kind: "canonical-settlement-plan-1",
				bytes: Buffer.from(canonical).toString("base64"),
			});
			expect(Buffer.byteLength(native)).toBeLessThanOrEqual(resource.nativeStorageByteLength);
		}
	);
	it.each([
		[64, 1_024],
		[1, 65_536],
		[16, 4_096],
	])("bounds %i hand-back records of %i operation bytes added by a frontier resolution", (records, operation) => {
		// Model issuance-image-capacity.qnt (HB, noHandBackReserve): a frontier resolution that hands
		// operations back must stay within the forecast taken before it, so the reserve covers every
		// free record slot at the shared operation budget.
		const count = 128;
		const bytes = new Uint8Array(geometry.maxContextByteLength),
			digest = hashDomain("ts-drp/settlement-source-context/v1", bytes);
		const expiries = Array.from({ length: count }, (_, index) => {
			const exactCanonicalContextBytes = new Uint8Array(geometry.maxExpiryByteLength).fill(index % 251, 0, 4);
			exactCanonicalContextBytes.set(new Uint8Array(new Uint32Array([index]).buffer), 4);
			return {
				digest: hashDomain("ts-drp/settlement-source-context/v1", exactCanonicalContextBytes),
				exactCanonicalContextBytes,
			};
		});
		const base = Number.MAX_SAFE_INTEGER - 2 * count;
		const plan = requireSettlementPlan(
			{
				scope,
				revision: Number.MAX_SAFE_INTEGER,
				fenceSequence: Number.MAX_SAFE_INTEGER,
				entries: expiries.map((expiry, index) => ({
					sourceSequence: base + index,
					sourceDigest: new Uint8Array(32),
					sourceContextDigest: digest,
					sourceResolutionDigest: expiry.digest,
					sourceResolutionKind: "frontier" as const,
					disposition: "expire" as const,
					replacementSequence: null,
				})),
				sourceContexts: [{ digest, exactCanonicalContextBytes: bytes }, ...expiries].sort((a, b) =>
					Buffer.compare(a.digest, b.digest)
				),
				handBacks: Array.from({ length: records }, (_, index) => ({
					sourceSequence: base + index,
					sourceDigest: new Uint8Array(32).fill(7),
					sourceEpoch: Number.MAX_SAFE_INTEGER,
					intent: 63,
					exactCanonicalOperationBytes: new Uint8Array(operation).fill(9),
					reissueSequence: Number.MAX_SAFE_INTEGER,
				})),
			},
			scope
		);
		expect(plan).toBeDefined();
		expect(plan.handBacks).toHaveLength(records);
		const canonical = encodeCanonical(plan),
			resource = issuanceSourceCustodyPlanResourceForSizing(scope, null, count, geometry, operation);
		expect(canonical.byteLength).toBeLessThanOrEqual(resource.byteLength);
		const native = JSON.stringify({
			kind: "canonical-settlement-plan-1",
			bytes: Buffer.from(canonical).toString("base64"),
		});
		expect(Buffer.byteLength(native)).toBeLessThanOrEqual(resource.nativeStorageByteLength);
		// The default reserve (no preimage bound) is the codec's whole shared budget, and covers this plan too.
		expect(issuanceSourceCustodyPlanResourceForSizing(scope, null, count, geometry).byteLength).toBeGreaterThanOrEqual(
			resource.byteLength
		);
	});
	// G22 (sized >= written): a hand-back record's reissue (plan effect "hand-back") sets its
	// reissueSequence in a plan write the custody image must hold, so an unconsumed record is charged
	// at its consumed width: a maximum reissueSequence, never the null it carries now.
	it.each([0, 4])(
		"charges an unconsumed hand-back record at its widest legal (consumed) width, %i potential sources",
		(count) => {
			const plan = (reissueSequence: number | null): SettlementPlan =>
				requireSettlementPlan(
					{
						scope,
						revision: 1,
						fenceSequence: null,
						entries: [],
						handBacks: [
							{
								sourceSequence: 5,
								sourceDigest: new Uint8Array(32).fill(7),
								sourceEpoch: 3,
								intent: 0,
								exactCanonicalOperationBytes: new Uint8Array(OPERATION).fill(9),
								reissueSequence,
							},
						],
					},
					scope
				);
			const unconsumed = plan(null),
				consumed = plan(Number.MAX_SAFE_INTEGER);
			expect(unconsumed).toBeDefined();
			expect(consumed).toBeDefined();
			const sizedUnconsumed = issuanceSourceCustodyPlanResourceForSizing(scope, unconsumed, count, geometry, OPERATION);
			const sizedConsumed = issuanceSourceCustodyPlanResourceForSizing(scope, consumed, count, geometry, OPERATION);
			expect(sizedUnconsumed.byteLength).toBeGreaterThanOrEqual(sizedConsumed.byteLength);
			expect(sizedUnconsumed.nativeStorageByteLength).toBeGreaterThanOrEqual(sizedConsumed.nativeStorageByteLength);
			expect(sizedUnconsumed.items).toBeGreaterThanOrEqual(sizedConsumed.items);
			expect(sizedUnconsumed.maxDepth).toBeGreaterThanOrEqual(sizedConsumed.maxDepth);
			expect(sizedUnconsumed.byteLength).toBeGreaterThanOrEqual(encodeCanonical(consumed).byteLength);
		}
	);
	// G22 (sized >= written): a refused replay's hand-back (fix/refused-replay-settlement, decision row 97)
	// is a legal plan write from any plan holding, or about to hold, an unreplaced and unresolved
	// rebase/transform entry. In ONE write the entry becomes `expire` with `handedBack {fromIntent, reason}`,
	// and its intents become hand-back records that carry `reason`. The plan reserved before that write
	// must charge both fields at their widest encoding, as an unconsumed record's reissueSequence is charged.
	// Widest: 64 records (SETTLEMENT_HAND_BACK_LIMITS.maxRecords) sharing the whole operation budget.
	const REASONS = ["application-state-limit", "admission-rejected", "transient-exhausted"] as const;
	const widestReason = REASONS.reduce((a, b) =>
		encodeCanonical(b).byteLength > encodeCanonical(a).byteLength ? b : a
	);
	const RECORD_OPERATION = SETTLEMENT_HAND_BACK_LIMITS.maxOperationBytes / SETTLEMENT_HAND_BACK_LIMITS.maxRecords;
	const sourceEntry = (disposition: "rebase" | "expire"): SettlementPlan["entries"][number] => ({
		sourceSequence: 5,
		sourceDigest: new Uint8Array(32).fill(7),
		disposition,
		replacementSequence: null,
		...(disposition === "expire" ? { handedBack: { fromIntent: 0, reason: widestReason } } : {}),
	});
	const handedBackPlan = (): SettlementPlan =>
		requireSettlementPlan(
			{
				scope,
				revision: 2,
				fenceSequence: null,
				entries: [sourceEntry("expire")],
				handBacks: Array.from({ length: SETTLEMENT_HAND_BACK_LIMITS.maxRecords }, (_, intent) => ({
					reason: widestReason,
					sourceSequence: 5,
					sourceDigest: new Uint8Array(32).fill(7),
					sourceEpoch: 3,
					intent,
					exactCanonicalOperationBytes: new Uint8Array(RECORD_OPERATION).fill(9),
					reissueSequence: null,
				})),
			},
			scope
		);
	it.each([
		["an existing unreplaced rebase entry", 0],
		["an existing unreplaced rebase entry", 4],
		["a potential source", 1],
		["a potential source", 4],
	] as const)(
		"charges a refused replay's hand-back (handedBack entry, records with reason) at its widest width: %s, %i potential sources",
		(from, count) => {
			const planned = requireSettlementPlan(
				{ scope, revision: 1, fenceSequence: null, entries: [sourceEntry("rebase")] },
				scope
			);
			const prior =
				from === "a potential source"
					? requireSettlementPlan({ scope, revision: 1, fenceSequence: null, entries: [] }, scope)
					: planned;
			const after = handedBackPlan();
			expect(prior).toBeDefined();
			expect(after).toBeDefined();
			// The hand-back write is legal from the planned entry (for a potential source, once its entry is planned).
			expect(() => assertSettlementPlanProgressTransition(planned, after)).not.toThrow();
			const remaining = from === "a potential source" ? count - 1 : count;
			const sizedPrior = issuanceSourceCustodyPlanResourceForSizing(scope, prior, count, geometry, RECORD_OPERATION);
			const sizedAfter = issuanceSourceCustodyPlanResourceForSizing(
				scope,
				after,
				remaining,
				geometry,
				RECORD_OPERATION
			);
			expect(sizedPrior.byteLength).toBeGreaterThanOrEqual(sizedAfter.byteLength);
			expect(sizedPrior.nativeStorageByteLength).toBeGreaterThanOrEqual(sizedAfter.nativeStorageByteLength);
			expect(sizedPrior.items).toBeGreaterThanOrEqual(sizedAfter.items);
			expect(sizedPrior.maxDepth).toBeGreaterThanOrEqual(sizedAfter.maxDepth);
			expect(sizedPrior.byteLength).toBeGreaterThanOrEqual(encodeCanonical(after).byteLength);
		}
	);
	// G22 (sized >= written), refused replay x track 46: the refused row is a reissued move's row (it has a
	// reissueOrigins entry). The ONE hand-back write expires it with the widest handedBack, writes records
	// carrying BOTH the widest reason and the move's origin, and drops that entry (its job passes to the
	// records). With the entry bound full the origin reserve has no free entry left, so only the records'
	// own charge can hold their origins. Sequences near the safe-integer maximum: every integer at its
	// widest encoding.
	it.each([
		["one reissue-origin entry", 1],
		["the reissue-origin entry bound full", SETTLEMENT_HAND_BACK_LIMITS.maxRecords],
	] as const)(
		"charges a refused replay's hand-back of a reissued move (reason and origin on every record): %s",
		(_label, origins) => {
			const base = Number.MAX_SAFE_INTEGER - 1_000;
			const reissued = base + 500;
			const origin = base + 1;
			const others = Array.from({ length: origins - 1 }, (_, index) => ({
				originSequence: base + 2 + index,
				reissueSequence: base + 600 + index,
			}));
			const entry = (disposition: "rebase" | "expire"): Record<string, unknown> => ({
				sourceSequence: reissued,
				sourceDigest: new Uint8Array(32).fill(7),
				disposition,
				replacementSequence: null,
				...(disposition === "expire" ? { handedBack: { fromIntent: 0, reason: widestReason } } : {}),
			});
			const prior = copySettlementPlan(
				{
					scope,
					revision: base,
					fenceSequence: null,
					entries: [entry("rebase")],
					reissueOrigins: [{ originSequence: origin, reissueSequence: reissued }, ...others],
				},
				scope
			);
			const after = copySettlementPlan(
				{
					scope,
					revision: base + 1,
					fenceSequence: null,
					entries: [entry("expire")],
					handBacks: Array.from({ length: SETTLEMENT_HAND_BACK_LIMITS.maxRecords }, (_, intent) => ({
						reason: widestReason,
						sourceSequence: reissued,
						sourceDigest: new Uint8Array(32).fill(7),
						sourceEpoch: Number.MAX_SAFE_INTEGER,
						intent,
						originSequence: origin,
						exactCanonicalOperationBytes: new Uint8Array(RECORD_OPERATION).fill(9),
						reissueSequence: null,
					})),
					...(others.length === 0 ? {} : { reissueOrigins: others }),
				},
				scope
			);
			if (prior === undefined || after === undefined) throw new Error("both plans are well formed");
			expect(
				after.handBacks?.every((record) => record.reason === widestReason && record.originSequence === origin)
			).toBe(true);
			expect(() => assertSettlementPlanProgressTransition(prior, after)).not.toThrow();
			for (const count of [0, 4]) {
				const sizedPrior = issuanceSourceCustodyPlanResourceForSizing(scope, prior, count, geometry, RECORD_OPERATION);
				const sizedAfter = issuanceSourceCustodyPlanResourceForSizing(scope, after, count, geometry, RECORD_OPERATION);
				expect(sizedPrior.byteLength, `${count} potential sources`).toBeGreaterThanOrEqual(
					encodeCanonical(after).byteLength
				);
				expect(sizedPrior.byteLength).toBeGreaterThanOrEqual(sizedAfter.byteLength);
				expect(sizedPrior.nativeStorageByteLength).toBeGreaterThanOrEqual(sizedAfter.nativeStorageByteLength);
				expect(sizedPrior.items).toBeGreaterThanOrEqual(sizedAfter.items);
				expect(sizedPrior.maxDepth).toBeGreaterThanOrEqual(sizedAfter.maxDepth);
			}
		}
	);
	it("charges the same custody alternative in exact and warmed native forecasts", () => {
		const commit = d109bCommit(scope, 0, 0);
		const intent = {
			kind: "v3-issuance-pending-unsigned-1" as const,
			authorSequence: 0,
			canonicalPreimageBytes: commit.envelope.canonicalPreimageBytes,
			digest: hashDomain("ts-drp/vertex/v3", commit.envelope.canonicalPreimageBytes),
		};
		const exact = issuanceUnsignedPostimageWidths(empty, scope, intent, null, geometry);
		const plain = issuanceUnsignedPostimageWidths(empty, scope, intent, null);
		const warmed = issuanceOrdinaryFinishingCapacityWidths({
			rows: empty,
			scope,
			control: null,
			maxAdditionalCurrentIssued: 1,
			maxCanonicalPreimageByteLength: intent.canonicalPreimageBytes.byteLength,
			sourceCustody: geometry,
		});
		expect(exact.final.canonicalRowsBytes - plain.final.canonicalRowsBytes).toBeGreaterThan(
			geometry.maxContextByteLength
		);
		expect(warmed.ordinaryFinal.canonicalRowsBytes).toBeGreaterThanOrEqual(exact.final.canonicalRowsBytes);
		// Rule A: the control names custody plans by digest; their images are charged in the rows above.
		expect(requireFixture(warmed.planRewriteResource).byteLength).toBeLessThan(geometry.maxContextByteLength);
	});
	it("accepts the exact native carrier ceiling and refuses one byte below with maximum source and completion contexts", () => {
		const size = issuanceSourceCustodyPlanResourceForSizing(scope, null, 128, geometry, OPERATION);
		expect(
			issuanceSourceCustodyPlanResourceForSizing(
				scope,
				null,
				128,
				{ ...geometry, maxNativeReadByteLength: size.nativeStorageByteLength },
				OPERATION
			)
		).toEqual(size);
		expect(() =>
			issuanceSourceCustodyPlanResourceForSizing(
				scope,
				null,
				128,
				{ ...geometry, maxNativeReadByteLength: size.nativeStorageByteLength - 1 },
				OPERATION
			)
		).toThrow("native read bound");
	});
	it("retains existing whole contexts when reserving another epoch completion", () => {
		const context = (
			size: number,
			marker: number
		): { digest: Uint8Array; exactCanonicalContextBytes: Uint8Array<ArrayBuffer> } => {
			const exactCanonicalContextBytes = new Uint8Array(size).fill(marker);
			return {
				digest: hashDomain("ts-drp/settlement-source-context/v1", exactCanonicalContextBytes),
				exactCanonicalContextBytes,
			};
		};
		const source = context(geometry.maxContextByteLength, 1),
			proof = context(geometry.maxCompletionByteLength, 2);
		const prior = requireSettlementPlan(
			{
				scope,
				revision: 0,
				fenceSequence: null,
				entries: [
					{
						sourceSequence: 0,
						sourceDigest: new Uint8Array(32),
						sourceContextDigest: source.digest,
						sourceResolutionDigest: proof.digest,
						disposition: "committed",
						replacementSequence: null,
					},
				],
				sourceContexts: [source, proof].sort((a, b) => Buffer.compare(a.digest, b.digest)),
			},
			scope
		);
		const baseline = issuanceSourceCustodyPlanResourceForSizing(scope, null, 1, geometry, OPERATION);
		const retained = issuanceSourceCustodyPlanResourceForSizing(scope, prior, 1, geometry, OPERATION);
		expect(retained.byteLength - baseline.byteLength).toBeGreaterThan(
			source.exactCanonicalContextBytes.length + proof.exactCanonicalContextBytes.length
		);
		expect(() =>
			issuanceSourceCustodyPlanResourceForSizing(
				scope,
				prior,
				1,
				{ ...geometry, maxNativeReadByteLength: baseline.nativeStorageByteLength },
				OPERATION
			)
		).toThrow("native read bound");
	});
	it("refuses a native wrapper overflow even when the canonical plan still fits", () => {
		const size = issuanceSourceCustodyPlanResourceForSizing(scope, null, 1, geometry, OPERATION);
		expect(() =>
			issuanceSourceCustodyPlanResourceForSizing(
				scope,
				null,
				1,
				{ ...geometry, maxNativeReadByteLength: size.byteLength },
				OPERATION
			)
		).toThrow("native read bound");
	});
	// fix/creator-replaced-source-resolution (b): a completed replacement entry may later carry a write-once
	// replaced-source frontier resolution (the scope and frontier kind on a `rebase`/`transform` with its
	// replacement) and its signed receipt context. Both forms are charged: every potential row, and every
	// existing completed replacement entry that is still unresolved.
	const receipts = (count: number): { digest: Uint8Array; exactCanonicalContextBytes: Uint8Array<ArrayBuffer> }[] =>
		Array.from({ length: count }, (_, index) => {
			const exactCanonicalContextBytes = new Uint8Array(geometry.maxExpiryByteLength).fill(index % 251, 0, 4);
			exactCanonicalContextBytes.set(new Uint8Array(new Uint32Array([index]).buffer), 4);
			return {
				digest: hashDomain("ts-drp/settlement-source-context/v1", exactCanonicalContextBytes),
				exactCanonicalContextBytes,
			};
		});
	it.each([64, 128])(
		"bounds %i potential sources replaced and resolved as replaced sources beside a maximum completion",
		(count) => {
			const bytes = new Uint8Array(geometry.maxContextByteLength),
				digest = hashDomain("ts-drp/settlement-source-context/v1", bytes);
			const proof = new Uint8Array(geometry.maxCompletionByteLength + count * geometry.maxCompletionMemberByteLength),
				completion = hashDomain("ts-drp/settlement-source-context/v1", proof);
			const resolutions = receipts(count - 1),
				base = Number.MAX_SAFE_INTEGER - count;
			const raw = {
				scope,
				revision: Number.MAX_SAFE_INTEGER,
				fenceSequence: null,
				entries: [
					{
						sourceSequence: base,
						sourceDigest: new Uint8Array(32),
						sourceContextDigest: digest,
						sourceResolutionDigest: completion,
						disposition: "committed" as const,
						replacementSequence: null,
					},
					...resolutions.map((receipt, index) => ({
						sourceSequence: base + 1 + index,
						sourceDigest: new Uint8Array(32),
						sourceContextDigest: digest,
						sourceResolutionDigest: receipt.digest,
						sourceResolutionKind: "frontier" as const,
						sourceResolutionScope: "replaced-source" as const,
						disposition: "transform" as const,
						replacementSequence: Number.MAX_SAFE_INTEGER - index,
					})),
				],
				sourceContexts: [
					{ digest, exactCanonicalContextBytes: bytes },
					{ digest: completion, exactCanonicalContextBytes: proof },
					...resolutions,
				].sort((a, b) => Buffer.compare(a.digest, b.digest)),
			};
			const canonical = encodeCanonical(raw),
				resource = issuanceSourceCustodyPlanResourceForSizing(scope, null, count, geometry);
			expect(canonical.byteLength, "the replaced-source form of every potential row is charged").toBeLessThanOrEqual(
				resource.byteLength
			);
			const native = JSON.stringify({
				kind: "canonical-settlement-plan-1",
				bytes: Buffer.from(canonical).toString("base64"),
			});
			expect(Buffer.byteLength(native)).toBeLessThanOrEqual(resource.nativeStorageByteLength);
			expect(
				copySettlementPlan(raw as never, scope)?.entries.filter(
					(entry) => Reflect.get(entry, "sourceResolutionScope") === "replaced-source"
				)
			).toHaveLength(count - 1);
		}
	);
	it.each([1, 64])(
		"charges the resolution and receipt an existing completed replacement entry may still gain (%i entries)",
		(count) => {
			const base = 1_000;
			const completed = Array.from({ length: count }, (_, index) => ({
				sourceSequence: base + index,
				sourceDigest: new Uint8Array(32).fill(index),
				disposition: "transform" as const,
				replacementSequence: Number.MAX_SAFE_INTEGER - index,
			}));
			const prior = requireSettlementPlan({ scope, revision: 7, fenceSequence: null, entries: completed }, scope);
			expect(prior).toBeDefined();
			const resolutions = receipts(count);
			// The reserve always holds one current-epoch context and one completion beside them: the receipts
			// are charged on top of both, not inside their slack.
			const bytes = new Uint8Array(geometry.maxContextByteLength).fill(1),
				proof = new Uint8Array(geometry.maxCompletionByteLength + count * geometry.maxCompletionMemberByteLength).fill(
					2
				);
			const reserved = [bytes, proof].map((exactCanonicalContextBytes) => ({
				digest: hashDomain("ts-drp/settlement-source-context/v1", exactCanonicalContextBytes),
				exactCanonicalContextBytes,
			}));
			const raw = {
				...prior,
				revision: 8,
				entries: completed.map((entry, index) => ({
					...entry,
					sourceResolutionDigest: resolutions[index].digest,
					sourceResolutionKind: "frontier" as const,
					sourceResolutionScope: "replaced-source" as const,
				})),
				sourceContexts: [...reserved, ...resolutions].sort((a, b) => Buffer.compare(a.digest, b.digest)),
			};
			const canonical = encodeCanonical(raw),
				resource = issuanceSourceCustodyPlanResourceForSizing(scope, prior, 0, geometry);
			expect(
				canonical.byteLength,
				"the existing entries' replaced-source form and receipts are charged"
			).toBeLessThanOrEqual(resource.byteLength);
			const native = JSON.stringify({
				kind: "canonical-settlement-plan-1",
				bytes: Buffer.from(canonical).toString("base64"),
			});
			expect(Buffer.byteLength(native)).toBeLessThanOrEqual(resource.nativeStorageByteLength);
		}
	);
	it("separates observed live nativeIssuance census from hypothetical post-close sourceCustody plan growth", () => {
		const commit = d109bCommit(scope, 0, 0);
		const preimageLength = commit.envelope.canonicalPreimageBytes.byteLength;
		const withCustody = issuanceOrdinaryFinishingCapacityWidths({
			rows: empty,
			scope,
			control: null,
			maxAdditionalCurrentIssued: 5,
			maxCanonicalPreimageByteLength: preimageLength,
			sourceCustody: geometry,
		});
		const withoutCustody = issuanceOrdinaryFinishingCapacityWidths({
			rows: empty,
			scope,
			control: null,
			maxAdditionalCurrentIssued: 5,
			maxCanonicalPreimageByteLength: preimageLength,
		});
		const withoutCustodyMax = Math.max(
			withoutCustody.ordinaryPending.nativeCensusBytes,
			withoutCustody.ordinaryFinal.nativeCensusBytes
		);
		const withCustodyMax = Math.max(
			withCustody.ordinaryPending.nativeCensusBytes,
			withCustody.ordinaryFinal.nativeCensusBytes
		);
		// Live same-epoch rows.plans does not grow with hypothetical post-close sourceCustody plans,
		// while ordinaryPending/ordinaryFinal retain the full custody alternative.
		expect(withCustody.observedNativeCensusBytes).toBe(withoutCustodyMax);
		expect(withoutCustody.observedNativeCensusBytes).toBe(withoutCustodyMax);
		expect(withCustodyMax - withCustody.observedNativeCensusBytes).toBeGreaterThan(geometry.maxContextByteLength);
	});
});
