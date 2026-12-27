import { CanonicalEncodingError, compareBytes, decodeCanonical, encodeCanonical, hashDomain } from "@ts-drp/canonical";
import {
	canonicalValuesEqual,
	canonicalWidth,
	decodeCanonicalExactness,
	encodeCanonicalSized,
	scanCanonicalFields,
} from "@ts-drp/canonical/exact";

const SETTLEMENT_SOURCE_SCAN_KEYS = Object.freeze(["settlementSource"] as const);

import { canonicalEmptyRecordWidth, canonicalKeyWidth, isEmptyCanonicalRecord } from "./canonical-key-width.js";
import {
	applySettlementPlanEffect,
	assertDurableIssueBatchEffects,
	assertDurableIssueScope,
	compareDurableIssuanceCompoundKeys,
	copyDurableIssuanceBytes,
	copyDurableIssueScope,
	copySettlementPlan,
	copySettlementPlanEffect,
	createDurableIssuanceFailure,
	DurableIssuanceInvalidArgumentError,
	isClosedDurableIssuanceRecord,
	isValidDurableAuthorSequence,
	isValidDurableScopeField,
	normalizeSettlementSourceAuthorities,
	settlementEntriesShareRow,
	settlementEntryNamesOwnRow,
	settlementEntrySourceRoom,
	settlementReplacementLastLogicalTimeFromPreimage,
	settlementSourceContextsForEntries,
} from "./contract.js";
import { potentialEntryCharge } from "./potential-entry-width.js";
import { durablePreimageHeader } from "./preimage-header.js";
import { settlementReserveRowWidths } from "./settlement-reserve-width.js";
import {
	type DurableIssueCommit,
	type DurableIssueScope,
	type DurableIssueSignContext,
	type DurableLineage,
	MAXIMUM_DURABLE_ISSUE_BATCH_COMMITS,
	SETTLEMENT_HAND_BACK_LIMITS,
	SETTLEMENT_MEMBER_FRONTIER_MAX_BYTES,
	SETTLEMENT_REPLACEMENT_DIGEST_LIMITS,
	SETTLEMENT_SOURCE_AUTHORITY_LIMITS,
	type SettlementEntryHandBackReason,
	type SettlementPlan,
} from "./types.js";
import {
	detachIssuanceVerifiedValue,
	issuanceExactBytesEqual,
	IssuanceVerifiedOnceBytes,
	type IssuanceVerifiedOnceCounts,
} from "./verified-once.js";

// Reuse the issuance owner's existing finite canonical envelope. Not protocol eligibility.
export const ISSUANCE_RETIREMENT_LIMITS = Object.freeze({
	maxRows: SETTLEMENT_REPLACEMENT_DIGEST_LIMITS.maxItems,
	maxBytes: SETTLEMENT_REPLACEMENT_DIGEST_LIMITS.maxBytes,
});
export interface DurableIssuanceRetirementHole {
	readonly author: string;
	readonly authorSequence: number;
	readonly digest: string;
}
export interface DurableIssuanceRetirementPreparation {
	readonly decisionDigest: string;
	readonly sourceProofDigest: string;
	readonly throughEpoch: number;
	/**
	 * Rule H (model issuance-image-capacity.qnt): rows at or below the floor retire unless listed in
	 * protectedRecords; rows above it are kept by the floor itself, so the rollback window costs no
	 * record. Present exactly in a control-2 preparation; a legacy (control-1) preparation's floor is
	 * its throughEpoch. See issuanceRetirementFloor.
	 */
	readonly floorEpoch?: number;
	readonly protectedRecords: readonly DurableIssuanceRetirementHole[];
	/** Bounded exact native image delta. This is recovery custody, never eligibility. */
	readonly planRewrite?: DurableIssuanceRetirementPlanRewrite;
}
/**
 * The native plan delta of one retirement. Legacy (-1) carries both exact plan images inline. Rule A
 * (-2) carries only their digests: while the preparation is active its BEFORE plan is the live plan
 * row and AFTER is derived again by the forward law; the commit moves the BEFORE bytes to the
 * store's one side row (issuanceRetirementPlanBeforeRecord), read only to reconstruct the source.
 */
export type DurableIssuanceRetirementPlanRewrite =
	| DurableIssuanceRetirementPlanRewriteBytes
	| DurableIssuanceRetirementPlanRewriteDigests;
export interface DurableIssuanceRetirementPlanRewriteBytes {
	readonly kind: "v3-issuance-retirement-plan-rewrite-1";
	readonly sourceImageDigest: string;
	readonly targetImageDigest: string;
	readonly plans: readonly Readonly<{ before: Uint8Array; after: Uint8Array }>[];
}
export interface DurableIssuanceRetirementPlanRewriteDigests {
	readonly kind: "v3-issuance-retirement-plan-rewrite-2";
	readonly sourceImageDigest: string;
	readonly targetImageDigest: string;
	readonly plans: readonly Readonly<{ author: string; beforeDigest: string; afterDigest: string }>[];
}
export type DurableIssuanceRetirementControlKind =
	| "v3-issuance-retirement-control-1"
	| "v3-issuance-retirement-control-2";
export interface DurableIssuanceRetirementControl {
	readonly kind: DurableIssuanceRetirementControlKind;
	readonly objectId: string;
	readonly incarnation: string;
	readonly revision: number;
	readonly sequence: number;
	readonly active: Readonly<{ sequence: number; preparation: DurableIssuanceRetirementPreparation }> | null;
	readonly completed: DurableIssuanceRetirementPreparation | null;
}
export interface DurableIssuanceRetirementImage {
	readonly imageDigest: string;
	readonly logicalBytes: number;
	readonly lineageCount: number;
	readonly issuedCount: number;
	readonly outboxCount: number;
	readonly planCount: number;
}
export interface IssuanceRetirementRows {
	readonly lineages: readonly Readonly<
		DurableIssueScope & {
			next: number;
			exhausted: boolean;
			prunedThroughAuthorSequence: number | null;
			pendingUnsigned?: DurableIssuancePendingUnsignedIntent;
			sequenceBlockIssuedThrough?: number;
			sequenceBlockGapCount?: number;
		}
	>[];
	readonly issued: readonly Readonly<
		DurableIssueScope & {
			authorSequence: number;
			canonicalPreimageBytes: Uint8Array;
			digest: Uint8Array;
			signature: Uint8Array;
		}
	>[];
	readonly outbox: readonly Readonly<
		DurableIssueScope & { authorSequence: number; digest: Uint8Array; publishState: "pending" | "published" }
	>[];
	readonly plans: readonly SettlementPlan[];
}

/** Mechanical, bounded custody of one selected ordinal; never signing authority. */
export interface DurableIssuancePendingUnsignedIntent {
	readonly kind: "v3-issuance-pending-unsigned-1";
	readonly incarnation: string;
	readonly authorSequence: number;
	readonly canonicalPreimageBytes: Uint8Array;
	readonly digest: Uint8Array;
	readonly phase: "reserved" | "entered";
	readonly planEffect?: NonNullable<DurableIssueCommit["planEffect"]>;
	readonly exactCanonicalPlanBytes?: Uint8Array;
	/**
	 * A batched issue (transactIssueBatch): the batch's further intents at the following consecutive
	 * sequences, bound by this ONE marker before any of them is signed. They carry plan effects exactly
	 * when this intent does; exactCanonicalPlanBytes is the plan before the whole batch. The batch
	 * commits (or resumes) whole. Older readers refuse the field (closed record).
	 */
	readonly followingIntents?: readonly DurableIssuancePendingFollowingIntent[];
}

/** One further intent of a batched pending marker. */
export interface DurableIssuancePendingFollowingIntent {
	readonly authorSequence: number;
	readonly canonicalPreimageBytes: Uint8Array;
	readonly digest: Uint8Array;
	readonly planEffect?: NonNullable<DurableIssueCommit["planEffect"]>;
}

/** Every intent a pending marker binds, in sequence order (one, or a whole batch). */
export function issuancePendingIntents(
	pending: DurableIssuancePendingUnsignedIntent
): readonly DurableIssuancePendingFollowingIntent[] {
	return [
		{
			authorSequence: pending.authorSequence,
			canonicalPreimageBytes: pending.canonicalPreimageBytes,
			digest: pending.digest,
			...(pending.planEffect === undefined ? {} : { planEffect: pending.planEffect }),
		},
		...(pending.followingIntents ?? []),
	];
}

function captureIssuancePendingFollowingIntents(
	value: unknown,
	scope: DurableIssueScope,
	head: Readonly<{ authorSequence: number; planEffect?: NonNullable<DurableIssueCommit["planEffect"]> }>
): readonly DurableIssuancePendingFollowingIntent[] {
	if (
		!Array.isArray(value) ||
		Object.getPrototypeOf(value) !== Array.prototype ||
		value.length < 1 ||
		value.length > MAXIMUM_DURABLE_ISSUE_BATCH_COMMITS - 1 ||
		head.authorSequence > Number.MAX_SAFE_INTEGER - value.length
	)
		throw invalid();
	const intents = Array.from({ length: value.length }, (_, index): DurableIssuancePendingFollowingIntent => {
		const descriptor = Object.getOwnPropertyDescriptor(value, String(index));
		if (descriptor === undefined || !("value" in descriptor) || !descriptor.enumerable) throw invalid();
		const raw: unknown = descriptor.value;
		const hasEffect = raw !== null && typeof raw === "object" && Object.hasOwn(raw, "planEffect");
		if (
			!isClosedDurableIssuanceRecord(raw, [
				"authorSequence",
				"canonicalPreimageBytes",
				"digest",
				...(hasEffect ? ["planEffect"] : []),
			]) ||
			hasEffect !== (head.planEffect !== undefined)
		)
			throw invalid();
		const captured = captureIssuanceNativeSignInput({
			scope,
			exactCanonicalUnsignedVertexBytes: raw.canonicalPreimageBytes,
		});
		if (
			captured.sequence !== head.authorSequence + index + 1 ||
			raw.authorSequence !== captured.sequence ||
			!(raw.digest instanceof Uint8Array) ||
			!issuanceRetirementBytesEqual(captured.digest, raw.digest)
		)
			throw invalid();
		const planEffect = hasEffect ? copySettlementPlanEffect(raw.planEffect) : undefined;
		if (hasEffect && planEffect === undefined) throw invalid();
		return Object.freeze({
			authorSequence: captured.sequence,
			canonicalPreimageBytes: captured.bytes,
			digest: captured.digest,
			...(planEffect === undefined ? {} : { planEffect }),
		});
	});
	try {
		assertDurableIssueBatchEffects([head.planEffect, ...intents.map((intent) => intent.planEffect)]);
	} catch {
		throw invalid();
	}
	return Object.freeze(intents);
}

/** Validates stored original unsigned custody, without granting crypto eligibility. */
export function captureIssuancePendingUnsignedIntent(
	input: unknown,
	scope: DurableIssueScope
): DurableIssuancePendingUnsignedIntent {
	if (input === null || typeof input !== "object") throw invalid();
	const hasEffect = Object.hasOwn(input, "planEffect");
	const hasFollowing = Object.hasOwn(input, "followingIntents");
	if (
		!isClosedDurableIssuanceRecord(input, [
			"kind",
			"incarnation",
			"authorSequence",
			"canonicalPreimageBytes",
			"digest",
			"phase",
			...(hasEffect ? ["planEffect", "exactCanonicalPlanBytes"] : []),
			...(hasFollowing ? ["followingIntents"] : []),
		]) ||
		input.kind !== "v3-issuance-pending-unsigned-1" ||
		typeof input.incarnation !== "string" ||
		!/^[0-9a-f]{64}$/u.test(input.incarnation) ||
		(input.phase !== "reserved" && input.phase !== "entered")
	)
		throw invalid();
	const captured = captureIssuanceNativeSignInput({
		scope,
		exactCanonicalUnsignedVertexBytes: input.canonicalPreimageBytes,
	});
	if (
		captured.sequence !== input.authorSequence ||
		!(input.digest instanceof Uint8Array) ||
		!issuanceRetirementBytesEqual(captured.digest, input.digest)
	)
		throw invalid();
	const planEffect = hasEffect ? copySettlementPlanEffect(input.planEffect) : undefined;
	const planBytes =
		hasEffect && input.exactCanonicalPlanBytes instanceof Uint8Array
			? new Uint8Array(input.exactCanonicalPlanBytes)
			: undefined;
	if (
		hasEffect &&
		(planEffect === undefined ||
			planBytes === undefined ||
			planBytes.byteLength === 0 ||
			planBytes.byteLength > ISSUANCE_RETIREMENT_LIMITS.maxBytes)
	)
		throw invalid();
	if (planBytes !== undefined) {
		const decodedPlan = decodeCanonicalExactness(planBytes);
		const plan = copySettlementPlan(decodedPlan.value, scope);
		if (
			plan === undefined ||
			(decodedPlan.exact
				? !canonicalValuesEqual(plan, decodedPlan.value)
				: !issuanceRetirementBytesEqual(encodeCanonical(plan), planBytes))
		)
			throw invalid();
	}
	const followingIntents = hasFollowing
		? captureIssuancePendingFollowingIntents(input.followingIntents, scope, {
				authorSequence: captured.sequence,
				...(planEffect === undefined ? {} : { planEffect }),
			})
		: undefined;
	const detached: DurableIssuancePendingUnsignedIntent = {
		kind: "v3-issuance-pending-unsigned-1",
		incarnation: input.incarnation,
		authorSequence: captured.sequence,
		canonicalPreimageBytes: captured.bytes,
		digest: captured.digest,
		phase: input.phase,
		...(planEffect === undefined || planBytes === undefined ? {} : { planEffect, exactCanonicalPlanBytes: planBytes }),
		...(followingIntents === undefined ? {} : { followingIntents }),
	};
	canonicalWidth(detached, {
		maxBytes: ISSUANCE_RETIREMENT_LIMITS.maxBytes,
		maxDepth: 16,
		maxItems: ISSUANCE_RETIREMENT_LIMITS.maxRows * 32,
	});
	return Object.freeze(detached);
}

/** The unsigned fields of the original pending-intent codec, not an admission. */
export type IssuanceUnsignedProspectiveIntent = Omit<DurableIssuancePendingUnsignedIntent, "incarnation" | "phase">;

export interface IssuanceUnsignedPhaseWidths {
	readonly rowCount: number;
	readonly canonicalRowsBytes: number;
	readonly canonicalRowBytes: readonly number[];
	readonly encodedControlBytes: number;
	readonly nativeCensusBytes: number;
}

/** A numerical alternative for retaining accepted source work after a future
 * authenticated checkpoint. This is not a plan, source proof or disposition. */
export interface IssuanceSourceCustodyGeometry {
	readonly maxContextByteLength: number;
	readonly maxCompletionByteLength: number;
	readonly maxCompletionMemberByteLength: number;
	readonly maxExpiryByteLength: number;
	readonly maxNativeReadByteLength: number;
	/** The last-member frontier a removing close may persist once (absent: none charged). */
	readonly maxMemberFrontierByteLength?: number;
	/** The epoch whose close is the next one a plan write can apply: only own rows signed in it or
	 * later can still become new settlement sources (a close adds entries only for rows of its own
	 * epoch). Absent: every retained own row is a potential source. */
	readonly minSourceEpoch?: number;
}

/** Own rows that can still become NEW settlement sources (model issuance-image-capacity.qnt, rule
 * B): rows without an entry in the own plan (existing entries are charged exactly) whose signed
 * epoch is at least the geometry's minSourceEpoch. A row whose epoch does not decode counts. The
 * widest own preimage bounds a hand-back record's operation bytes. */
export function issuancePotentialSourceCustody(
	rows: Readonly<{
		issued: readonly Readonly<{
			objectId: string;
			author: string;
			authorSequence: number;
			canonicalPreimageBytes: Uint8Array;
		}>[];
		plans: readonly SettlementPlan[];
	}>,
	scope: DurableIssueScope,
	geometry: IssuanceSourceCustodyGeometry | undefined,
	/** Delta Q4a: the row's decoded epoch when a caller already derived it from this exact row. */
	epochOf?: (
		row: Readonly<{ objectId: string; author: string; authorSequence: number; canonicalPreimageBytes: Uint8Array }>
	) => number | undefined
): Readonly<{ count: number; maxPreimageByteLength: number }> {
	const own = rows.plans.find((plan) => plan.scope.objectId === scope.objectId && plan.scope.author === scope.author);
	// Only an entry for this room's own row covers it: a source-room entry may share the ordinal (decision row 119).
	const entered = new Set(
		(own?.entries ?? [])
			.filter((entry) => settlementEntrySourceRoom(entry) === undefined)
			.map((entry) => entry.sourceSequence)
	);
	let count = 0,
		maxPreimageByteLength = 0;
	for (const row of rows.issued) {
		if (row.objectId !== scope.objectId || row.author !== scope.author) continue;
		maxPreimageByteLength = Math.max(maxPreimageByteLength, row.canonicalPreimageBytes.byteLength);
		if (entered.has(row.authorSequence)) continue;
		const epoch =
			geometry?.minSourceEpoch === undefined
				? undefined
				: epochOf !== undefined
					? epochOf(row)
					: decodeDurableIssuancePreimage(row.canonicalPreimageBytes, row, row.authorSequence)?.epoch;
		if (geometry?.minSourceEpoch !== undefined && epoch !== undefined && epoch < geometry.minSourceEpoch) continue;
		count++;
	}
	return Object.freeze({ count, maxPreimageByteLength });
}

export const CANONICAL_SETTLEMENT_PLAN_STORAGE_KIND = "canonical-settlement-plan-1";
/** Exact ASCII JSON/base64 width used by the native whole-plan carrier. */
export function issuanceCanonicalSettlementPlanStorageByteLength(canonicalByteLength: number): number {
	if (
		!Number.isSafeInteger(canonicalByteLength) ||
		canonicalByteLength < 1 ||
		canonicalByteLength > ISSUANCE_RETIREMENT_LIMITS.maxBytes
	)
		throw invalid();
	return (
		JSON.stringify({ kind: CANONICAL_SETTLEMENT_PLAN_STORAGE_KIND, bytes: "" }).length +
		4 * Math.ceil(canonicalByteLength / 3)
	);
}

/** Original legacy native plan entries representation, shared with SQLite. */
export function issuanceLegacySettlementPlanEntriesJson(plan: SettlementPlan): string {
	return JSON.stringify(
		plan.entries.map((entry) => ({
			disposition: entry.disposition,
			...(entry.sourceObjectId === undefined ? {} : { sourceObjectId: entry.sourceObjectId }),
			...(entry.transformRefusal === undefined
				? {}
				: {
						transformRefusal: {
							...entry.transformRefusal,
							proposedIntentDigest: [...entry.transformRefusal.proposedIntentDigest],
						},
					}),
			...(entry.inheritance === undefined
				? {}
				: {
						inheritance: {
							...entry.inheritance,
							targetVertexDigest: [...entry.inheritance.targetVertexDigest],
						},
					}),
			...(entry.replacementProgress === undefined
				? {}
				: {
						replacementProgress: {
							chunks: entry.replacementProgress.chunks.map((chunk) => ({ ...chunk })),
							intentCount: entry.replacementProgress.intentCount,
							intentDigest: [...entry.replacementProgress.intentDigest],
							version: 1,
						},
					}),
			replacementSequence: entry.replacementSequence,
			sourceDigest: [...entry.sourceDigest],
			sourceSequence: entry.sourceSequence,
		}))
	);
}

// Every entry hand-back reason (types.ts SettlementEntryHandBackReason: a refused replay's, or the drain's
// supersession decline, decision row 120; `satisfies` keeps the list complete). G22: a reserve charges a
// hand-back field at the widest reason's encoding.
const SETTLEMENT_HAND_BACK_REASONS = {
	"application-state-limit": true,
	"admission-rejected": true,
	"transient-exhausted": true,
	"superseded": true,
} satisfies Record<SettlementEntryHandBackReason, true>;
const WIDEST_HAND_BACK_REASON = (Object.keys(SETTLEMENT_HAND_BACK_REASONS) as SettlementEntryHandBackReason[]).reduce(
	(widest, reason) => (canonicalWidth(reason) > canonicalWidth(widest) ? reason : widest)
);
/** The widest `handedBack` a refused replay's hand-back can write on an entry (its fromIntent at most a safe integer). */
const WIDEST_HANDED_BACK = Object.freeze({ fromIntent: Number.MAX_SAFE_INTEGER, reason: WIDEST_HAND_BACK_REASON });

/**
 * The four fixed entry alternatives a potential custody row may end as (the widest is charged): manual
 * review, frontier expiry, refused-replay hand-back, replaced-source transform. Their charge is a codec
 * constant (potential-entry-width.ts). Pinned by tests/potential-entry-widths.test.ts, which fails if a
 * field is added here without it.
 */
const ISSUANCE_POTENTIAL_ENTRY_ALTERNATIVES = Object.freeze([
	Object.freeze({ disposition: "manual-review", replacementSequence: null }),
	Object.freeze({ disposition: "expire", replacementSequence: null, sourceResolutionKind: "frontier" }),
	Object.freeze({ disposition: "expire", replacementSequence: null, handedBack: WIDEST_HANDED_BACK }),
	Object.freeze({
		disposition: "transform",
		replacementSequence: Number.MAX_SAFE_INTEGER,
		sourceResolutionKind: "replacement",
		sourceResolutionScope: "replaced-source",
	}),
]);

/** An entry a refused replay may still hand back: an unreplaced, unresolved rebase/transform decision
 * (the contract's one-way hand-back arrival, assertSettlementPlanProgressTransition). */
function refusedReplayHandBackPossible(entry: SettlementPlan["entries"][number]): boolean {
	return (
		entry.handedBack === undefined &&
		(entry.disposition === "rebase" || entry.disposition === "transform") &&
		entry.replacementSequence === null &&
		entry.sourceContextDigest === undefined &&
		entry.sourceResolutionDigest === undefined
	);
}

/** A completed single replacement that may still gain a replaced-source resolution (contract law). */
function replacedSourceResolvable(entry: SettlementPlan["entries"][number]): boolean {
	return (
		entry.sourceResolutionDigest === undefined &&
		(entry.disposition === "rebase" || entry.disposition === "transform") &&
		entry.replacementSequence !== null &&
		entry.replacementProgress === undefined &&
		entry.transformRefusal === undefined &&
		entry.sourceObjectId === undefined &&
		entry.inheritance === undefined
	);
}

export function issuanceSettlementPlanStorageByteLength(plan: SettlementPlan): number {
	return plan.sourceContexts === undefined &&
		plan.handBacks === undefined &&
		plan.memberFrontier === undefined &&
		plan.completedSourceCustody === undefined &&
		plan.reissueOrigins === undefined &&
		plan.sourceAuthorities === undefined &&
		!plan.entries.some((entry) => entry.handedBack !== undefined)
		? new TextEncoder().encode(issuanceLegacySettlementPlanEntriesJson(plan)).byteLength
		: issuanceCanonicalSettlementPlanStorageByteLength(canonicalWidth(plan, unsignedEncodingLimits));
}

/** Source-context and entry fields are sized by the original plan codec (G22: one bound). The charged set:
 * - every existing entry and context stays whole. An entry is charged at the widest form it can still take
 *   (frontier expiry, or replaced-source resolution).
 * - one open current-epoch context.
 * - rule D (model issuance-image-capacity.qnt): each potential row and each unresolved entry ends as a
 *   member of one new completion or with one expiry receipt, never both. The widest split is charged, and
 *   terminal entries may also be members.
 * - one replaced-source receipt (rule R) for each completed replacement that is still resolvable, and
 *   for each potential row.
 * - one displaced-source context and the completed-source custody marker when a completed replacement
 *   still lacks its context.
 * - the hand-back reserve (HB), each record with its origin, and the reissue-origin reserve (one entry per
 *   record slot that could still yield one, consumed records included, within the entry bound), and the
 *   last-member frontier when the geometry gives one.
 * Pinned by tests/source-custody-sizing-dispositions.test.ts. */
export function issuanceSourceCustodyPlanResourceForSizing(
	scope: DurableIssueScope,
	prior: SettlementPlan | null,
	maxSourceCount: number,
	geometry: IssuanceSourceCustodyGeometry,
	maxHandBackOperationByteLength: number = SETTLEMENT_HAND_BACK_LIMITS.maxOperationBytes
): Readonly<{
	byteLength: number;
	items: number;
	maxDepth: number;
	nativeStorageByteLength: number;
}> {
	assertDurableIssueScope(scope);
	const captured = prior === null ? null : copySettlementPlan(prior, scope);
	const hasMemberFrontierGeometry =
		typeof geometry === "object" && geometry !== null && Object.hasOwn(geometry, "maxMemberFrontierByteLength");
	const geometryKeys = [
		"maxContextByteLength",
		"maxCompletionByteLength",
		"maxCompletionMemberByteLength",
		"maxExpiryByteLength",
		"maxNativeReadByteLength",
		...(hasMemberFrontierGeometry ? ["maxMemberFrontierByteLength"] : []),
		...(typeof geometry === "object" && geometry !== null && Object.hasOwn(geometry, "minSourceEpoch")
			? ["minSourceEpoch"]
			: []),
	];
	if (
		captured === undefined ||
		!isClosedDurableIssuanceRecord(geometry, geometryKeys) ||
		(hasMemberFrontierGeometry &&
			(!Number.isSafeInteger(geometry.maxMemberFrontierByteLength) ||
				Number(geometry.maxMemberFrontierByteLength) < 1 ||
				Number(geometry.maxMemberFrontierByteLength) > SETTLEMENT_MEMBER_FRONTIER_MAX_BYTES)) ||
		(geometry.minSourceEpoch !== undefined &&
			(!Number.isSafeInteger(geometry.minSourceEpoch) || geometry.minSourceEpoch < 0)) ||
		!Number.isSafeInteger(maxHandBackOperationByteLength) ||
		maxHandBackOperationByteLength < 0 ||
		!Number.isSafeInteger(maxSourceCount) ||
		maxSourceCount < 0 ||
		maxSourceCount > ISSUANCE_RETIREMENT_LIMITS.maxRows ||
		!Number.isSafeInteger(geometry.maxContextByteLength) ||
		geometry.maxContextByteLength < 1 ||
		!Number.isSafeInteger(geometry.maxCompletionByteLength) ||
		geometry.maxCompletionByteLength < 1 ||
		!Number.isSafeInteger(geometry.maxCompletionMemberByteLength) ||
		geometry.maxCompletionMemberByteLength < 1 ||
		!Number.isSafeInteger(geometry.maxExpiryByteLength) ||
		geometry.maxExpiryByteLength < 1 ||
		!Number.isSafeInteger(geometry.maxNativeReadByteLength) ||
		geometry.maxNativeReadByteLength < 1 ||
		geometry.maxNativeReadByteLength > ISSUANCE_RETIREMENT_LIMITS.maxBytes ||
		geometry.maxContextByteLength + geometry.maxCompletionByteLength > geometry.maxNativeReadByteLength
	)
		throw invalid();
	const bytesWidth = (length: number): number => 1 + unsignedVaruintWidth(length) + length;
	const digest = bytesWidth(32),
		integer = canonicalWidth(Number.MAX_SAFE_INTEGER);
	const leaf = Object.freeze({ items: 1, maxDepth: 0 });
	const originalEntries = captured?.entries ?? [];
	if (originalEntries.length + maxSourceCount > ISSUANCE_RETIREMENT_LIMITS.maxRows) throw invalid();
	// An existing entry still without a resolution may later be resolved from the settlement
	// frontier: charge it as expire with the frontier kind too, keeping the wider form. A completed
	// replacement entry may instead gain a replaced-source resolution (kind and scope; its receipt is
	// charged with the contexts below).
	const originalEntryForms = (entry: SettlementPlan["entries"][number]): Record<string, unknown>[] => {
		const { sourceContextDigest: _context, sourceResolutionDigest: _resolution, ...fields } = entry;
		// The wider of the two replaced-source kinds ("replacement") is charged.
		if (replacedSourceResolvable(entry))
			return [fields, { ...fields, sourceResolutionKind: "replacement", sourceResolutionScope: "replaced-source" }];
		// A refused replay may still hand the entry back (G22): `expire` with the widest `handedBack`.
		const handedBack = refusedReplayHandBackPossible(entry)
			? [{ ...fields, disposition: "expire", handedBack: WIDEST_HANDED_BACK }]
			: [];
		return entry.sourceResolutionDigest !== undefined || entry.sourceContextDigest === undefined
			? [fields, ...handedBack]
			: [fields, { ...fields, disposition: "expire", sourceResolutionKind: "frontier" }, ...handedBack];
	};
	const entryWidths = originalEntries.map((entry) =>
		Math.max(
			...originalEntryForms(entry).map((fields) =>
				unsignedRecordWidth(fields, { sourceContextDigest: digest, sourceResolutionDigest: digest })
			)
		)
	);
	const entryShapes = originalEntries.map((entry) => {
		const shapes = originalEntryForms(entry).map((fields) =>
			unsignedRecordShape(fields, { sourceContextDigest: leaf, sourceResolutionDigest: leaf })
		);
		return Object.freeze({
			items: Math.max(...shapes.map((shape) => shape.items)),
			maxDepth: Math.max(...shapes.map((shape) => shape.maxDepth)),
		});
	});
	// A potential row ends in manual review, resolved from the settlement frontier (expire plus the
	// frontier kind), handed back by a refused replay (expire plus the widest handedBack), or replaced
	// with its source resolved as a replaced source; the widest is charged.
	// The alternatives and their widths are codec constants (potential-entry-width.ts).
	const { width: entryWidth, shape: entryShape } = potentialEntryCharge(
		ISSUANCE_POTENTIAL_ENTRY_ALTERNATIVES,
		unsignedRecordWidth,
		unsignedRecordShape
	);
	// Potential rows need not be current APPs. Counting all of them is a positive
	// bound only; actual retention must still authenticate and classify each row.
	for (let index = 0; index < maxSourceCount; index++) {
		entryWidths.push(entryWidth);
		entryShapes.push(entryShape);
	}
	const contexts = captured?.sourceContexts ?? [];
	const existingContextWidths = contexts.map((context) => canonicalWidth(context, unsignedEncodingLimits));
	const contextShape = unsignedRecordShape({}, { digest: leaf, exactCanonicalContextBytes: leaf });
	const contextShapes = [...contexts.map(unsignedCanonicalShape)];
	// Rule D (model issuance-image-capacity.qnt): a potential source or an unresolved entry ends
	// either as a completion member or with one expiry context, never both - the native plan
	// transition law changes a disposition only from unresolved, and a resolution never changes. A
	// terminal entry can still be a member of a new completion. The widest split is charged.
	// Outside the split, each completed replacement that may still gain a replaced-source resolution
	// (replacedSourceResolvable) adds one signed receipt, and a completed rebase/transform replacement
	// still without a context may gain its displaced source's context once, at the close that removes
	// its author (one displaced plane per close): one more open-sized context.
	// A potential row may also be replaced and then resolved as a replaced source: a terminal entry
	// stays a possible completion member, so such a row is charged as a member AND one receipt (this
	// dominates its expiry form, the receipt being expiry-sized). The split then ranges only over the
	// existing unresolved entries.
	const unresolved = originalEntries.filter(
		(entry) =>
			entry.sourceResolutionDigest === undefined &&
			entry.disposition !== "expire" &&
			entry.disposition !== "inherited" &&
			entry.replacementSequence === null
	).length;
	const either = maxSourceCount + unresolved,
		terminal = originalEntries.length - unresolved;
	const potentialReplacedSources = maxSourceCount;
	const replacedSourceReceipts = originalEntries.filter(replacedSourceResolvable).length + potentialReplacedSources;
	const completedWithoutContext = originalEntries.some(
		(entry) =>
			entry.sourceContextDigest === undefined &&
			entry.replacementSequence !== null &&
			(entry.disposition === "rebase" || entry.disposition === "transform")
	);
	const fixedExtraContexts = replacedSourceReceipts + (completedWithoutContext ? 1 : 0);
	const contextWidth = (length: number): number =>
		unsignedRecordWidth({}, { digest, exactCanonicalContextBytes: bytesWidth(length) });
	const existingContextBytes = contexts.reduce(
		(sum, context) => sum + context.exactCanonicalContextBytes.byteLength,
		0
	);
	const existingWidth = existingContextWidths.reduce((sum, width) => sum + width, 0);
	const expiryWidth = contextWidth(geometry.maxExpiryByteLength),
		openWidth = contextWidth(geometry.maxContextByteLength);
	const fixedExtraWidth = replacedSourceReceipts * expiryWidth + (completedWithoutContext ? openWidth : 0);
	const fixedExtraBytes =
		replacedSourceReceipts * geometry.maxExpiryByteLength +
		(completedWithoutContext ? geometry.maxContextByteLength : 0);
	let sourceContextsWidth = 0,
		rawContextBytes = 0;
	for (let members = potentialReplacedSources; members <= either; members++) {
		const completion = geometry.maxCompletionByteLength + (terminal + members) * geometry.maxCompletionMemberByteLength;
		const expiries = either - members;
		sourceContextsWidth = Math.max(
			sourceContextsWidth,
			1 +
				unsignedVaruintWidth(contexts.length + 2 + expiries + fixedExtraContexts) +
				existingWidth +
				openWidth +
				contextWidth(completion) +
				expiries * expiryWidth +
				fixedExtraWidth
		);
		rawContextBytes = Math.max(
			rawContextBytes,
			existingContextBytes +
				geometry.maxContextByteLength +
				completion +
				expiries * geometry.maxExpiryByteLength +
				fixedExtraBytes
		);
	}
	// Shapes: the most contexts (every split source an expiry, plus the fixed extra receipts).
	for (let index = 0; index < 2 + either - potentialReplacedSources + fixedExtraContexts; index++)
		contextShapes.push(contextShape);
	if (rawContextBytes > SETTLEMENT_REPLACEMENT_DIGEST_LIMITS.maxBytes)
		throw issuanceRetirementRefusal("source custody contexts exceed original plan bound");
	// Hand-back records already in the plan are charged exactly, an unconsumed one at its consumed
	// width (G22): its reissue (plan effect "hand-back") is a plan write that sets reissueSequence, so
	// the record is charged with a maximum reissueSequence, never the null it carries now. A frontier resolution of any
	// unresolved entry or potential source may add records (model issuance-image-capacity.qnt, HB):
	// while any such source exists, every free record slot is reserved. A record's operation is at
	// most the widest own source preimage (an intent's operation is part of its row's operation), and
	// the plan codec bounds all records' operations together by maxOperationBytes: the reserve takes
	// each free record's fixed fields at the widest length header plus the shared operation budget. A free
	// record may be written by a refused replay's hand-back, which carries `reason` (G22): it is charged at
	// the widest reason. An existing record keeps its own reason, or none, for good (written once).
	const existingHandBacks = captured?.handBacks ?? [];
	const operationBudget = Math.max(
		0,
		SETTLEMENT_HAND_BACK_LIMITS.maxOperationBytes -
			existingHandBacks.reduce((sum, record) => sum + record.exactCanonicalOperationBytes.byteLength, 0)
	);
	const freeHandBacks =
		either === 0
			? 0
			: Math.min(operationBudget, Math.max(0, SETTLEMENT_HAND_BACK_LIMITS.maxRecords - existingHandBacks.length));
	const recordOperation = Math.min(operationBudget, maxHandBackOperationByteLength);
	// Every record is charged as if it carries its move's origin (originSequence, written when the move
	// began before the record's row; track 46) and, being possibly a refused replay's hand-back, the widest
	// reason (row 97). A refused replay of a reissued move's row writes both on one record.
	const handBackFields = {
		sourceSequence: integer,
		sourceDigest: digest,
		sourceEpoch: integer,
		intent: integer,
		exactCanonicalOperationBytes: bytesWidth(recordOperation),
		reissueSequence: integer,
		originSequence: integer,
		reason: canonicalWidth(WIDEST_HAND_BACK_REASON),
	};
	const handBackOverhead = unsignedRecordWidth({}, handBackFields) - recordOperation;
	const reservedOperation = Math.min(operationBudget, freeHandBacks * recordOperation);
	const handBackShape = unsignedRecordShape(
		{},
		Object.fromEntries(Object.keys(handBackFields).map((key) => [key, leaf]))
	);
	// The widest each existing record can be written: an unconsumed record at its consumed width (a maximum
	// reissueSequence, bb6455fe), and a record without an origin with a maximum originSequence (track 46).
	// Both apply to the same record when it is unconsumed and has no origin.
	const widestHandBacks = existingHandBacks.map((record) => ({
		...record,
		...(record.reissueSequence === null ? { reissueSequence: Number.MAX_SAFE_INTEGER } : {}),
		...(record.originSequence === undefined ? { originSequence: Number.MAX_SAFE_INTEGER } : {}),
	}));
	const handBacks =
		existingHandBacks.length + freeHandBacks === 0
			? undefined
			: {
					width: unsignedArrayWidth([
						...widestHandBacks.map((record) => canonicalWidth(record, unsignedEncodingLimits)),
						...Array.from(
							{ length: freeHandBacks },
							(_, index) =>
								handBackOverhead +
								Math.floor(reservedOperation / freeHandBacks) +
								Number(index < reservedOperation % freeHandBacks)
						),
					]),
					shape: unsignedArrayShape([
						...widestHandBacks.map(unsignedCanonicalShape),
						...Array.from({ length: freeHandBacks }, () => handBackShape),
					]),
				};
	// Reissue origins (a separate bound from the records): existing entries exactly, and one more entry for
	// every record slot that could still yield one, up to the entry bound: each unconsumed record, each
	// reserved free record, and each consumed record (a window write drops it and frees its slot for a new
	// record; counting it only once dropped would let that maintenance write raise the forecast: model
	// issuance-image-capacity.qnt, O, mutant originReserveIgnoresConsumed). A reissue writes its entry in its
	// own issuance transaction; its admission sizes the plan after that effect, so the reserve here is what
	// covers it.
	const existingOrigins = captured?.reissueOrigins ?? [];
	const freeOrigins = Math.min(
		Math.max(0, SETTLEMENT_HAND_BACK_LIMITS.maxRecords - existingOrigins.length),
		existingHandBacks.length + freeHandBacks
	);
	const originWidth = unsignedRecordWidth({}, { originSequence: integer, reissueSequence: integer });
	const originShape = unsignedRecordShape({}, { originSequence: leaf, reissueSequence: leaf });
	const reissueOrigins =
		existingOrigins.length + freeOrigins === 0
			? undefined
			: {
					width: unsignedArrayWidth([
						...existingOrigins.map((entry) => canonicalWidth(entry, unsignedEncodingLimits)),
						...Array.from({ length: freeOrigins }, () => originWidth),
					]),
					shape: unsignedArrayShape([
						...existingOrigins.map(unsignedCanonicalShape),
						...Array.from({ length: freeOrigins }, () => originShape),
					]),
				};
	// The last-member frontier: the stored record exactly, or the one a removing close may persist.
	const memberFrontierLength =
		captured?.memberFrontier?.exactCanonicalContextBytes.byteLength ??
		(hasMemberFrontierGeometry ? Number(geometry.maxMemberFrontierByteLength) : undefined);
	const memberFrontier =
		memberFrontierLength === undefined
			? undefined
			: unsignedRecordWidth({}, { digest, exactCanonicalContextBytes: bytesWidth(memberFrontierLength) });
	// The completed-source custody marker: stored, or the one this close's completed-entry custody may write.
	const completedSourceCustody =
		captured?.completedSourceCustody === true || completedWithoutContext ? canonicalWidth(true) : undefined;
	// Source-authority records (rule R's source epochs). A stored record is charged exactly. A custody
	// write only narrows or drops records (a resolved row leaves its record); the room's merge at the next
	// install writes one, with the owed entries it adds, and only for the epoch it just closed: the
	// potential sources' epoch (geometry.minSourceEpoch). Each potential source may join that epoch's
	// record, so its record is charged with one more source per potential source, and when absent (and a
	// record slot is free) as a new record of the open context width (the record's bytes are that epoch's
	// source context: its anchor, signature, ACL and parameters).
	const storedAuthorities = captured?.sourceAuthorities ?? [];
	const authorityEpoch = maxSourceCount > 0 ? geometry.minSourceEpoch : undefined;
	const growingAuthority =
		authorityEpoch === undefined
			? undefined
			: storedAuthorities.find((record) => record.sourceEpoch === authorityEpoch);
	const newAuthority =
		authorityEpoch !== undefined &&
		growingAuthority === undefined &&
		storedAuthorities.length < SETTLEMENT_SOURCE_AUTHORITY_LIMITS.maxRecords;
	const potentialAuthoritySources = Array.from({ length: maxSourceCount }, () => integer);
	const authorityWidths = storedAuthorities.map((record) =>
		record !== growingAuthority
			? canonicalWidth(record, unsignedEncodingLimits)
			: unsignedRecordWidth(
					{ sourceEpoch: record.sourceEpoch },
					{
						digest,
						exactCanonicalAuthorityBytes: bytesWidth(record.exactCanonicalAuthorityBytes.byteLength),
						sources: unsignedArrayWidth([
							...record.sources.map((source) => canonicalWidth(source)),
							...potentialAuthoritySources,
						]),
					}
				)
	);
	const authorityShapes = storedAuthorities.map((record) =>
		record !== growingAuthority
			? unsignedCanonicalShape(record)
			: unsignedRecordShape(
					{ sourceEpoch: record.sourceEpoch },
					{
						digest: leaf,
						exactCanonicalAuthorityBytes: leaf,
						sources: unsignedArrayShape([...record.sources, ...potentialAuthoritySources].map(() => leaf)),
					}
				)
	);
	if (newAuthority) {
		authorityWidths.push(
			unsignedRecordWidth(
				{},
				{
					digest,
					exactCanonicalAuthorityBytes: bytesWidth(geometry.maxContextByteLength),
					sourceEpoch: integer,
					sources: unsignedArrayWidth(potentialAuthoritySources),
				}
			)
		);
		authorityShapes.push(
			unsignedRecordShape(
				{},
				{
					digest: leaf,
					exactCanonicalAuthorityBytes: leaf,
					sourceEpoch: leaf,
					sources: unsignedArrayShape(potentialAuthoritySources.map(() => leaf)),
				}
			)
		);
	}
	const sourceAuthorities = authorityWidths.length === 0 ? undefined : unsignedArrayWidth(authorityWidths);
	const byteLength = unsignedRecordWidth(
		{ scope },
		{
			revision: integer,
			fenceSequence: integer,
			entries: unsignedArrayWidth(entryWidths),
			sourceContexts: sourceContextsWidth,
			...(handBacks === undefined ? {} : { handBacks: handBacks.width }),
			...(memberFrontier === undefined ? {} : { memberFrontier }),
			...(completedSourceCustody === undefined ? {} : { completedSourceCustody }),
			...(reissueOrigins === undefined ? {} : { reissueOrigins: reissueOrigins.width }),
			...(sourceAuthorities === undefined ? {} : { sourceAuthorities }),
		}
	);
	const shape = unsignedRecordShape(
		{ scope },
		{
			revision: leaf,
			fenceSequence: leaf,
			entries: unsignedArrayShape(entryShapes),
			sourceContexts: unsignedArrayShape(contextShapes),
			...(handBacks === undefined ? {} : { handBacks: handBacks.shape }),
			...(memberFrontier === undefined ? {} : { memberFrontier: contextShape }),
			...(completedSourceCustody === undefined ? {} : { completedSourceCustody: leaf }),
			...(reissueOrigins === undefined ? {} : { reissueOrigins: reissueOrigins.shape }),
			...(authorityShapes.length === 0 ? {} : { sourceAuthorities: unsignedArrayShape(authorityShapes) }),
		}
	);
	const nativeStorageByteLength = issuanceCanonicalSettlementPlanStorageByteLength(byteLength);
	if (byteLength > geometry.maxNativeReadByteLength || nativeStorageByteLength > geometry.maxNativeReadByteLength)
		throw issuanceRetirementRefusal("source custody plan exceeds original native read bound");
	return Object.freeze({ byteLength, ...shape, nativeStorageByteLength });
}

function sourceCustodyPlanWidths(
	plans: readonly SettlementPlan[],
	scope: DurableIssueScope,
	sources: Readonly<{ count: number; maxPreimageByteLength: number }>,
	geometry: IssuanceSourceCustodyGeometry | undefined,
	nativeMaterialWithoutPlans: number
): Readonly<{
	widths: readonly number[];
	shapes: readonly IssuanceUnsignedCanonicalShape[];
}> {
	if (geometry === undefined)
		return {
			widths: plans.map((plan) => canonicalWidth(plan, unsignedEncodingLimits)),
			shapes: plans.map(unsignedCanonicalShape),
		};
	const own = plans.find((plan) => plan.scope.objectId === scope.objectId && plan.scope.author === scope.author);
	const resource = issuanceSourceCustodyPlanResourceForSizing(
		scope,
		own ?? null,
		sources.count,
		geometry,
		sources.maxPreimageByteLength
	);
	const widths = plans.map((plan) =>
		plan === own ? resource.byteLength : canonicalWidth(plan, unsignedEncodingLimits)
	);
	const shapes = plans.map((plan) => (plan === own ? resource : unsignedCanonicalShape(plan)));
	if (own === undefined) {
		widths.push(resource.byteLength);
		shapes.push(resource);
	}
	const nativeStorage =
		nativeMaterialWithoutPlans +
		resource.nativeStorageByteLength +
		plans
			.filter((plan) => plan !== own)
			.reduce((total, plan) => total + issuanceSettlementPlanStorageByteLength(plan), 0);
	if (!Number.isSafeInteger(nativeStorage) || nativeStorage > geometry.maxNativeReadByteLength)
		throw issuanceRetirementRefusal("source custody native material exceeds original read bound");
	return { widths, shapes };
}

function checkSourceCustodyNativeWidths(
	widths: IssuanceUnsignedPhaseWidths,
	geometry: IssuanceSourceCustodyGeometry | undefined
): IssuanceUnsignedPhaseWidths {
	if (geometry !== undefined && widths.canonicalRowsBytes > geometry.maxNativeReadByteLength)
		throw issuanceRetirementRefusal("source custody canonical census exceeds original read bound");
	return widths;
}

type UnsignedFinalRows = Omit<IssuanceRetirementRows, "issued"> & {
	readonly issued: readonly Omit<IssuanceRetirementRows["issued"][number], "signature">[];
};
function unsignedFinalRows(
	rows: IssuanceRetirementRows | UnsignedFinalRows,
	scope: DurableIssueScope,
	pending: Pick<
		DurableIssuancePendingUnsignedIntent,
		"authorSequence" | "canonicalPreimageBytes" | "digest" | "planEffect" | "exactCanonicalPlanBytes"
	>
): UnsignedFinalRows {
	const current = rows.lineages.find((l) => l.author === scope.author && l.objectId === scope.objectId);
	const effectiveNext = current?.sequenceBlockIssuedThrough ?? current?.next;
	if (current === undefined || effectiveNext !== pending.authorSequence || current.exhausted)
		throw issuanceRetirementRefusal("unsigned postimage lineage changed");
	const { pendingUnsigned: _pending, ...rest } = current;
	const nextSeq =
		pending.authorSequence === Number.MAX_SAFE_INTEGER ? pending.authorSequence : pending.authorSequence + 1;
	const insideOpenBlock = current.sequenceBlockIssuedThrough !== undefined && pending.authorSequence < current.next;
	const lineages = rows.lineages.map((l) =>
		l === current
			? {
					...rest,
					exhausted: pending.authorSequence === Number.MAX_SAFE_INTEGER,
					next: insideOpenBlock ? current.next : nextSeq,
					...(current.sequenceBlockIssuedThrough === undefined ? {} : { sequenceBlockIssuedThrough: nextSeq }),
				}
			: l
	);
	let plans = rows.plans;
	if (pending.planEffect !== undefined) {
		const plan = plans.find((p) => p.scope.author === scope.author && p.scope.objectId === scope.objectId);
		if (
			plan === undefined ||
			pending.exactCanonicalPlanBytes === undefined ||
			!issuanceRetirementBytesEqual(encodeCanonical(plan), pending.exactCanonicalPlanBytes)
		)
			throw issuanceRetirementRefusal("unsigned settlement context changed");
		const updated = applySettlementPlanEffect(
			plan,
			pending.planEffect,
			pending.authorSequence,
			settlementReplacementLastLogicalTimeFromPreimage(pending.canonicalPreimageBytes)
		);
		plans = plans.map((p) => (p === plan ? updated : p));
	}
	const unsignedRow = {
		...scope,
		authorSequence: pending.authorSequence,
		canonicalPreimageBytes: pending.canonicalPreimageBytes,
		digest: pending.digest,
	};
	const outbox = {
		...scope,
		authorSequence: pending.authorSequence,
		digest: pending.digest,
		publishState: "pending" as const,
	};
	return { lineages, issued: [...rows.issued, unsignedRow], outbox: [...rows.outbox, outbox], plans };
}

const unsignedEncodingLimits = Object.freeze({
	maxBytes: ISSUANCE_RETIREMENT_LIMITS.maxBytes,
	maxDepth: 16,
	maxItems: ISSUANCE_RETIREMENT_LIMITS.maxRows * 128,
});
interface IssuanceUnsignedCanonicalShape {
	readonly items: number;
	readonly maxDepth: number;
}
/** Encoded BYTES is one scalar node, including preimages and exact plans.
 * Decoded native ARRAY/RECORD fields keep all keys and children. */
function unsignedCanonicalShape(value: unknown): IssuanceUnsignedCanonicalShape {
	if (Array.isArray(value)) return unsignedArrayShape(value.map(unsignedCanonicalShape));
	if (value !== null && typeof value === "object" && !(value instanceof Uint8Array))
		return unsignedRecordShape(
			{},
			Object.fromEntries(Object.entries(value).map(([key, child]) => [key, unsignedCanonicalShape(child)]))
		);
	return Object.freeze({ items: 1, maxDepth: 0 });
}
function unsignedArrayShape(children: readonly IssuanceUnsignedCanonicalShape[]): IssuanceUnsignedCanonicalShape {
	// The decoder charges collection edges, then each recursively decoded node.
	const items = 1 + children.length + children.reduce((sum, child) => sum + child.items, 0);
	const maxDepth =
		children.length === 0 ? 0 : 1 + children.reduce((deepest, child) => Math.max(deepest, child.maxDepth), 0);
	if (
		!Number.isSafeInteger(items) ||
		items > unsignedEncodingLimits.maxItems ||
		maxDepth > unsignedEncodingLimits.maxDepth
	)
		throw invalid();
	return Object.freeze({ items, maxDepth });
}
function unsignedRecordShape(
	known: Readonly<Record<string, unknown>>,
	unknown: Readonly<Record<string, IssuanceUnsignedCanonicalShape>>
): IssuanceUnsignedCanonicalShape {
	if (Object.keys(unknown).some((key) => Object.hasOwn(known, key))) throw invalid();
	const children = [...Object.values(known).map(unsignedCanonicalShape), ...Object.values(unknown)];
	const items = 1 + children.reduce((sum, child) => sum + 3 + child.items, 0);
	const maxDepth =
		children.length === 0 ? 0 : 1 + children.reduce((deepest, child) => Math.max(deepest, child.maxDepth), 0);
	if (
		!Number.isSafeInteger(items) ||
		items > unsignedEncodingLimits.maxItems ||
		maxDepth > unsignedEncodingLimits.maxDepth
	)
		throw invalid();
	return Object.freeze({ items, maxDepth });
}
function unsignedVaruintWidth(value: number): number {
	if (!Number.isSafeInteger(value) || value < 0) throw invalid();
	let width = 1;
	for (let rest = value; rest >= 128; rest = Math.floor(rest / 128)) width++;
	return width;
}
function unsignedRecordWidth(
	known: Readonly<Record<string, unknown>>,
	unknown: Readonly<Record<string, number>>
): number {
	const keys = Object.keys(known),
		extra = Object.keys(unknown);
	if (extra.some((key) => keys.includes(key))) throw invalid();
	// The empty known record and every key are constants of the codec (canonical-key-width.ts).
	const knownWidth = isEmptyCanonicalRecord(known)
		? canonicalEmptyRecordWidth()
		: canonicalWidth(known, unsignedEncodingLimits);
	let width = knownWidth - unsignedVaruintWidth(keys.length) + unsignedVaruintWidth(keys.length + extra.length);
	for (const key of extra) {
		const length = unknown[key];
		if (length === undefined || !Number.isSafeInteger(length) || length < 0) throw invalid();
		width += canonicalKeyWidth(key) + length;
	}
	if (!Number.isSafeInteger(width) || width > ISSUANCE_RETIREMENT_LIMITS.maxBytes)
		throw issuanceRetirementRefusal("unsigned postimage exceeds byte bound");
	return width;
}
function unsignedArrayWidth(widths: readonly number[]): number {
	return 1 + unsignedVaruintWidth(widths.length) + widths.reduce((sum, width) => sum + width, 0);
}

function unsignedNativeControlWidth(
	control: DurableIssuanceRetirementControl | null,
	objectId: string,
	delta: number
): number {
	const original = control === null ? null : captureIssuanceRetirementControl(control);
	if (original !== null && original.objectId !== objectId) throw invalid();
	const known = original ?? {
		kind: "v3-issuance-retirement-control-1",
		objectId,
		revision: 0,
		sequence: 0,
		active: null,
		completed: null,
	};
	if (!Number.isSafeInteger(delta) || delta < 0 || known.revision > Number.MAX_SAFE_INTEGER - delta)
		throw issuanceRetirementRefusal("issuance retirement revision exhausted");
	const projected = { ...known, revision: known.revision + delta };
	return original === null
		? unsignedRecordWidth(projected, { incarnation: 1 + unsignedVaruintWidth(64) + 64 })
		: encodeIssuanceRetirementControl(projected as DurableIssuanceRetirementControl).byteLength;
}

function unsignedNativeImageWidth(
	canonicalRowsBytes: number,
	lineageCount: number,
	issuedCount: number,
	outboxCount: number,
	planCount: number
): number {
	return unsignedRecordWidth(
		{ logicalBytes: canonicalRowsBytes, lineageCount, issuedCount, outboxCount, planCount },
		{ imageDigest: 1 + unsignedVaruintWidth(64) + 64 }
	);
}

function unsignedNativePhaseWidths(
	lineageWidths: readonly number[],
	issuedWidths: readonly number[],
	outboxWidths: readonly number[],
	planWidths: readonly number[],
	encodedControlBytes: number
): IssuanceUnsignedPhaseWidths {
	const canonicalRowBytes = [...lineageWidths, ...issuedWidths, ...outboxWidths, ...planWidths];
	const rowCount = canonicalRowBytes.length;
	if (rowCount > ISSUANCE_RETIREMENT_LIMITS.maxRows)
		throw issuanceRetirementRefusal("unsigned postimage exceeds row bound");
	const canonicalRowsBytes = unsignedRecordWidth(
		{},
		{
			lineages: unsignedArrayWidth(lineageWidths),
			issued: unsignedArrayWidth(issuedWidths),
			outbox: unsignedArrayWidth(outboxWidths),
			plans: unsignedArrayWidth(planWidths),
		}
	);
	const imageWidth = unsignedNativeImageWidth(
		canonicalRowsBytes,
		lineageWidths.length,
		issuedWidths.length,
		outboxWidths.length,
		planWidths.length
	);
	const nativeCensusBytes = unsignedRecordWidth(
		{},
		{
			rows: canonicalRowsBytes,
			image: imageWidth,
			control: encodedControlBytes,
		}
	);
	return Object.freeze({
		rowCount,
		canonicalRowsBytes,
		canonicalRowBytes: Object.freeze(canonicalRowBytes),
		encodedControlBytes,
		nativeCensusBytes,
	});
}
function unsignedRowsWidth(
	rows: ReturnType<typeof unsignedFinalRows>
): Readonly<{ rowCount: number; logicalBytes: number }> {
	const rowCount = rows.lineages.length + rows.issued.length + rows.outbox.length + rows.plans.length;
	if (rowCount > ISSUANCE_RETIREMENT_LIMITS.maxRows)
		throw issuanceRetirementRefusal("unsigned postimage exceeds row bound");
	// OBJECT count5->6 stays one varuint; UNKNOWN BYTES64 has tag+varuint+64.
	const logicalBytes = canonicalWidth(rows, unsignedEncodingLimits) + canonicalWidth("signature") + 1 + 1 + 64;
	if (logicalBytes > ISSUANCE_RETIREMENT_LIMITS.maxBytes)
		throw issuanceRetirementRefusal("unsigned postimage exceeds byte bound");
	return Object.freeze({ logicalBytes, rowCount });
}

/**
 * Exact mechanical size of the eventual native pair and settlement effect.
 * The registered signature contributes only UNKNOWN BYTES64 width, never a
 * dummy signed row or exact-byte deduplication. Native component, not full quote.
 * @param rows - Complete normalized native rows.
 * @param scope - Original addressed lineage.
 * @param pending - Original exact pending intent.
 * @returns Native final-row encoding width and cardinality.
 */
export function issuanceUnsignedPostimageCharge(
	rows: IssuanceRetirementRows,
	scope: DurableIssueScope,
	pending: DurableIssuancePendingUnsignedIntent
): Readonly<{ logicalBytes: number; rowCount: number }> {
	if (pending.followingIntents !== undefined) return issuanceUnsignedBatchPostimageCharge(rows, scope, pending);
	return unsignedRowsWidth(unsignedFinalRows(rows, scope, pending));
}

/**
 * Exact mechanical size of a whole batch's eventual native rows: every intent's issued/outbox pair (each
 * signature charged at its UNKNOWN BYTES64 width) and the plan after every effect, applied in order with
 * the single-commit law. Charged once, before the batch's marker; a refusal writes nothing.
 * @param rows - Complete normalized native rows (the lineage at the batch's first sequence).
 * @param scope - Original addressed lineage.
 * @param pending - The batch marker (head intent, followingIntents, plan bytes before the batch).
 * @returns Native final-row encoding width and cardinality.
 */
export function issuanceUnsignedBatchPostimageCharge(
	rows: IssuanceRetirementRows,
	scope: DurableIssueScope,
	pending: Pick<
		DurableIssuancePendingUnsignedIntent,
		| "authorSequence"
		| "canonicalPreimageBytes"
		| "digest"
		| "planEffect"
		| "exactCanonicalPlanBytes"
		| "followingIntents"
	>
): Readonly<{ logicalBytes: number; rowCount: number }> {
	const intents = [
		{
			authorSequence: pending.authorSequence,
			canonicalPreimageBytes: pending.canonicalPreimageBytes,
			digest: pending.digest,
			...(pending.planEffect === undefined ? {} : { planEffect: pending.planEffect }),
		},
		...(pending.followingIntents ?? []),
	];
	let final: IssuanceRetirementRows | UnsignedFinalRows = rows;
	let planBytes = pending.exactCanonicalPlanBytes;
	for (const intent of intents) {
		final = unsignedFinalRows(final, scope, {
			authorSequence: intent.authorSequence,
			canonicalPreimageBytes: intent.canonicalPreimageBytes,
			digest: intent.digest,
			...(intent.planEffect === undefined ? {} : { planEffect: intent.planEffect, exactCanonicalPlanBytes: planBytes }),
		});
		if (intent.planEffect !== undefined) {
			const plan = final.plans.find(
				(value) => value.scope.author === scope.author && value.scope.objectId === scope.objectId
			);
			if (plan === undefined) throw issuanceRetirementRefusal("unsigned settlement context changed");
			planBytes = encodeCanonical(plan);
		}
	}
	const rowCount = final.lineages.length + final.issued.length + final.outbox.length + final.plans.length;
	if (rowCount > ISSUANCE_RETIREMENT_LIMITS.maxRows)
		throw issuanceRetirementRefusal("unsigned batch postimage exceeds row bound");
	// Each new row lacks only its signature field: OBJECT count stays one varuint; UNKNOWN BYTES64 is tag+varuint+64.
	const logicalBytes =
		canonicalWidth(final, unsignedEncodingLimits) + intents.length * (canonicalWidth("signature") + 1 + 1 + 64);
	if (logicalBytes > ISSUANCE_RETIREMENT_LIMITS.maxBytes)
		throw issuanceRetirementRefusal("unsigned batch postimage exceeds byte bound");
	return Object.freeze({ logicalBytes, rowCount });
}

const settlementReserveDigest = new Uint8Array(32);
// One plan entry at its widest ordinary shape: every optional digest present and one
// replacement-progress chunk. A replacement split into further chunks is not reserved.
const SETTLEMENT_RESERVE_PLAN_ENTRY_BYTES = canonicalWidth({
	sourceContextDigest: settlementReserveDigest,
	sourceResolutionDigest: settlementReserveDigest,
	sourceResolutionKind: "frontier",
	sourceSequence: Number.MAX_SAFE_INTEGER,
	sourceDigest: settlementReserveDigest,
	disposition: "manual-review",
	replacementSequence: Number.MAX_SAFE_INTEGER,
	replacementProgress: {
		version: 1,
		intentCount: Number.MAX_SAFE_INTEGER,
		intentDigest: settlementReserveDigest,
		chunks: [
			{
				replacementSequence: Number.MAX_SAFE_INTEGER,
				throughIntent: Number.MAX_SAFE_INTEGER,
				lastLogicalTime: Number.MAX_SAFE_INTEGER,
			},
		],
	},
});
// A replacement's preimage differs from its source's in its dependencies (at most
// maxDependencies lowercase-hex digests), its epoch, anchor and logical time. The anchor is a
// digest of the same width; the scalars are each at most one maximal integer wider.
const SETTLEMENT_RESERVE_DEPENDENCY_BYTES = canonicalWidth("0".repeat(64));
const SETTLEMENT_RESERVE_SCALAR_BYTES = 3 * canonicalWidth(Number.MAX_SAFE_INTEGER) + 8;
// The unsigned row of this move still lacks its 64-byte signature field.
const SETTLEMENT_RESERVE_SIGNATURE_BYTES = canonicalWidth("signature") + 1 + unsignedVaruintWidth(64) + 64;
// The next settlement's fence: a header-only vertex (small control operation) and its outbox row.
const SETTLEMENT_RESERVE_FENCE_BYTES = 1_024;

/** One own row's issued and outbox rows, as the Writer's image holds them (the signature once signed). */
type SettlementReserveOwnRow = Readonly<
	DurableIssueScope & {
		authorSequence: number;
		canonicalPreimageBytes: Uint8Array;
		digest: Uint8Array;
		signature?: Uint8Array;
	}
>;
/** Rows and bytes against the issuance bound (an image, a reserve, or their sum). */
export type IssuanceSettlementReserveWidth = Readonly<{ rowCount: number; logicalBytes: number }>;

/**
 * The fixed part of a settlement Writer's reserve: the next settlement's fence pair and, when the
 * Writer has no plan yet, its plan row.
 * @param hasPlan - Whether the Writer's image holds its settlement plan.
 * @param maxDependencies - The room's dependency bound (the fence's dependencies).
 * @returns The fixed reserve width.
 */
export function issuanceSettlementReserveFixed(
	hasPlan: boolean,
	maxDependencies: number
): IssuanceSettlementReserveWidth {
	return Object.freeze({
		rowCount: 2 + (hasPlan ? 0 : 1),
		logicalBytes:
			2 * (SETTLEMENT_RESERVE_FENCE_BYTES + maxDependencies * SETTLEMENT_RESERVE_DEPENDENCY_BYTES) +
			(hasPlan ? 0 : SETTLEMENT_RESERVE_FENCE_BYTES),
	});
}

/**
 * What one own row of the epoch reserves: its settlement replacement (the row and its outbox row at
 * their widths, a signature when still unsigned, and the replacement's widening and plan entry).
 * @param scope - The Writer's lineage.
 * @param source - The own row.
 * @param maxDependencies - The room's dependency bound.
 * @returns The two rows and their reserved bytes.
 */
export function issuanceSettlementReserveSource(
	scope: DurableIssueScope,
	source: SettlementReserveOwnRow,
	maxDependencies: number
): IssuanceSettlementReserveWidth {
	const outbox = { ...scope, authorSequence: source.authorSequence, digest: source.digest, publishState: "published" };
	return Object.freeze({
		rowCount: 2,
		logicalBytes: settlementReserveSourceBytes(
			canonicalWidth(source, unsignedEncodingLimits),
			source.signature === undefined,
			canonicalWidth(outbox, unsignedEncodingLimits),
			maxDependencies
		),
	});
}

/**
 * One own row's reserved bytes from its row and outbox row widths (issuanceSettlementReserveSource's sum).
 * @param sourceWidth - The row's canonical width.
 * @param unsigned - Whether the row still lacks its signature.
 * @param outboxWidth - Its published outbox row's canonical width.
 * @param maxDependencies - The room's dependency bound.
 * @returns The reserved bytes.
 */
function settlementReserveSourceBytes(
	sourceWidth: number,
	unsigned: boolean,
	outboxWidth: number,
	maxDependencies: number
): number {
	return (
		sourceWidth +
		(unsigned ? SETTLEMENT_RESERVE_SIGNATURE_BYTES : 0) +
		outboxWidth +
		SETTLEMENT_RESERVE_PLAN_ENTRY_BYTES +
		SETTLEMENT_RESERVE_SCALAR_BYTES +
		maxDependencies * SETTLEMENT_RESERVE_DEPENDENCY_BYTES +
		1 +
		unsignedVaruintWidth(maxDependencies)
	);
}

/**
 * The one admission decision of a settlement Writer's own new move: its image (with the move) plus its
 * reserve must fit the issuance row and byte bound.
 * @param image - The Writer's image with the move.
 * @param reserve - The reserve of the move's epoch (this move included).
 * @returns `undefined` when it fits, else which bound refuses.
 */
export function issuanceSettlementReserveRefusal(
	image: IssuanceSettlementReserveWidth,
	reserve: IssuanceSettlementReserveWidth
): "row" | "byte" | undefined {
	if (image.rowCount + reserve.rowCount > ISSUANCE_RETIREMENT_LIMITS.maxRows) return "row";
	if (image.logicalBytes + reserve.logicalBytes > ISSUANCE_RETIREMENT_LIMITS.maxBytes) return "byte";
	return undefined;
}

/**
 * Admission of a settlement-profile Writer's own new move against its later settlement: the
 * eventual postimage of this move, plus one settlement replacement for every own issued row of
 * this move's epoch (this one included), plus the next settlement's fence pair and, when absent,
 * its plan row, fits the same row and byte bound the replacements are issued under. The creator
 * may close the epoch without any of these rows (it has accepted none of them yet, as far as this
 * Writer knows); the Writer then replaces each one at its successor's install, which must not be
 * refused. Own rows are ordered by author sequence and their epochs never decrease, so the epoch's
 * rows are a suffix found by binary search over memoized preimage headers. The arithmetic is the
 * reserve helpers above, which the creator's forecast (issuanceSettlementReserveForecast) shares.
 * @param rows - Complete normalized native rows before this move.
 * @param scope - The move's lineage.
 * @param pending - The move's exact pending intent.
 * @param reserve - The caller's settlement replacement reserve parameters.
 * @returns The reserved row and byte counts (diagnostic); throws the typed row/byte refusal.
 */
export function issuanceSettlementReplacementReserveCharge(
	rows: IssuanceRetirementRows,
	scope: DurableIssueScope,
	pending: Pick<DurableIssuancePendingUnsignedIntent, "authorSequence" | "canonicalPreimageBytes" | "digest">,
	reserve: Readonly<{ maxDependencies: number }>
): Readonly<{ rowCount: number; logicalBytes: number; sources: number }> {
	const { maxDependencies } = captureSettlementReplacementReserve(reserve);
	const finalRows = unsignedFinalRows(rows, scope, pending);
	const final = unsignedRowsWidth(finalRows);
	const epochOf = (bytes: Uint8Array): number => {
		const epoch = durablePreimageHeader(bytes).epoch;
		if (typeof epoch !== "number" || !Number.isSafeInteger(epoch) || epoch < 0) throw invalid();
		return epoch;
	};
	const epoch = epochOf(pending.canonicalPreimageBytes);
	const own = finalRows.issued
		.filter((row) => row.author === scope.author && row.objectId === scope.objectId)
		.sort((left, right) => left.authorSequence - right.authorSequence);
	let low = 0;
	for (let high = own.length; low < high; ) {
		const middle = (low + high) >>> 1;
		if (epochOf((own[middle] as (typeof own)[number]).canonicalPreimageBytes) < epoch) low = middle + 1;
		else high = middle;
	}
	const sources = own.slice(low);
	const hasPlan = finalRows.plans.some(
		(plan) => plan.scope.author === scope.author && plan.scope.objectId === scope.objectId
	);
	const fixed = issuanceSettlementReserveFixed(hasPlan, maxDependencies);
	let rowCount = fixed.rowCount;
	let logicalBytes = fixed.logicalBytes;
	// unsignedRowsWidth just encoded every row under the same limits: an ordinary row's widths follow from the
	// codec's width rules (settlement-reserve-width.ts); any other row is encoded as before.
	const measure = sources.length === 0 ? undefined : settlementReserveRowWidths(scope);
	for (const source of sources) {
		const widths = measure?.(source);
		if (widths === undefined) {
			const charge = issuanceSettlementReserveSource(scope, source, maxDependencies);
			rowCount += charge.rowCount;
			logicalBytes += charge.logicalBytes;
		} else {
			rowCount += 2;
			logicalBytes += settlementReserveSourceBytes(widths.source, !widths.signed, widths.outbox, maxDependencies);
		}
	}
	const refused = issuanceSettlementReserveRefusal(final, { rowCount, logicalBytes });
	if (refused !== undefined)
		throw issuanceRetirementRefusal(
			`unsigned postimage exceeds ${refused} bound with its settlement replacement reserve`
		);
	return Object.freeze({ rowCount, logicalBytes, sources: sources.length });
}

// The widest own-row, lineage and plan shapes a forecast charges (every scalar at its widest).
const forecastDigest = new Uint8Array(32);
const forecastSignature = new Uint8Array(64);
const forecastWidths = new Map<number, number>();
// The image's object and four array headers, each array count at its widest under the row bound.
const forecastImageFrame = (): number =>
	canonicalWidth({ issued: [], lineages: [], outbox: [], plans: [] }) +
	4 * (unsignedVaruintWidth(ISSUANCE_RETIREMENT_LIMITS.maxRows) - 1) +
	canonicalWidth("signature") +
	1 +
	1 +
	64;

/**
 * Creator-side forecast of a settlement Writer's admission: how many more own moves the Writer can
 * still admit in the current epoch, from what the creator knows (a count of the Writer's own rows
 * still in its image, its own rows of the current epoch, and an upper bound on one own row's
 * canonical preimage length). Every unknown is charged at its widest (each row's sequence and
 * signature, the lineage row, a plan row holding an entry per retained row, the reserve's absent-plan
 * row), so with counts and a preimage bound that are not lower than the Writer's own, the answer is
 * never more than the Writer's own admission (issuanceSettlementReplacementReserveCharge) allows.
 * @param input - The forecast's inputs.
 * @param input.scope - The Writer's lineage.
 * @param input.maxDependencies - The room's dependency bound.
 * @param input.retainedRows - Own rows of earlier epochs still in the Writer's image (at least).
 * @param input.epochRows - Own rows of the current epoch (at least).
 * @param input.rowPreimageBytes - Canonical preimage length bound of every one of those rows and of the next moves.
 * @returns The moves still admissible this epoch (0 when the next one is refused).
 */
export function issuanceSettlementReserveForecast(
	input: Readonly<{
		scope: DurableIssueScope;
		maxDependencies: number;
		retainedRows: number;
		epochRows: number;
		rowPreimageBytes: number;
	}>
): number {
	const { maxDependencies } = captureSettlementReplacementReserve({ maxDependencies: input.maxDependencies });
	for (const value of [input.retainedRows, input.epochRows, input.rowPreimageBytes])
		if (!Number.isSafeInteger(value) || value < 0) throw invalid();
	const preimageBytes = input.rowPreimageBytes;
	let pair = forecastWidths.get(preimageBytes);
	if (pair === undefined) {
		const row = {
			...input.scope,
			authorSequence: Number.MAX_SAFE_INTEGER,
			canonicalPreimageBytes: new Uint8Array(preimageBytes),
			digest: forecastDigest,
			signature: forecastSignature,
		};
		const outbox = {
			...input.scope,
			authorSequence: Number.MAX_SAFE_INTEGER,
			digest: forecastDigest,
			publishState: "published",
		};
		pair = canonicalWidth(row, unsignedEncodingLimits) + canonicalWidth(outbox, unsignedEncodingLimits);
		if (forecastWidths.size > 64) forecastWidths.clear();
		forecastWidths.set(preimageBytes, pair);
	}
	const source = issuanceSettlementReserveSource(
		input.scope,
		{
			...input.scope,
			authorSequence: Number.MAX_SAFE_INTEGER,
			canonicalPreimageBytes: new Uint8Array(preimageBytes),
			digest: forecastDigest,
		},
		maxDependencies
	);
	const lineage = canonicalWidth({
		...input.scope,
		exhausted: false,
		next: Number.MAX_SAFE_INTEGER,
		prunedThroughAuthorSequence: Number.MAX_SAFE_INTEGER,
	});
	const fixed = issuanceSettlementReserveFixed(false, maxDependencies);
	const frame = forecastImageFrame();
	// With `more` further moves admitted: the image (lineage, plan, every own row pair) and the epoch's reserve.
	const refusedAt = (more: number): boolean => {
		const own = input.retainedRows + input.epochRows + more;
		const epochRows = input.epochRows + more;
		const image = {
			rowCount: 2 + 2 * own,
			logicalBytes:
				frame + lineage + SETTLEMENT_RESERVE_FENCE_BYTES + own * (pair + SETTLEMENT_RESERVE_PLAN_ENTRY_BYTES),
		};
		const reserve = {
			rowCount: fixed.rowCount + epochRows * source.rowCount,
			logicalBytes: fixed.logicalBytes + epochRows * source.logicalBytes,
		};
		return issuanceSettlementReserveRefusal(image, reserve) !== undefined;
	};
	if (refusedAt(1)) return 0;
	let low = 1;
	let high = ISSUANCE_RETIREMENT_LIMITS.maxRows;
	while (low < high) {
		const middle = (low + high + 1) >>> 1;
		if (refusedAt(middle)) high = middle - 1;
		else low = middle;
	}
	return low;
}

/**
 * Sizes complete original native reserve/entered/pair census carriers.
 * Unknown born incarnation STRING64, imageDigest STRING64 and signature BYTES64
 * contribute lengths only. No placeholder identity, signature or image is made.
 * Existing native codec limits and original settlement-effect owner remain in force.
 * @param rows - Actual complete normalized native rows before this job.
 * @param scope - Original addressed lineage.
 * @param input - Captured unsigned intent fields, without a fabricated phase/incarnation.
 * @param control - Actual native control, or its actual absence before birth.
 * @returns Non-deduplicated encoded carrier widths, never a ledger or admission.
 */
export function issuanceUnsignedPostimageWidths(
	rows: IssuanceRetirementRows,
	scope: DurableIssueScope,
	input: IssuanceUnsignedProspectiveIntent,
	control: DurableIssuanceRetirementControl | null,
	sourceCustody?: IssuanceSourceCustodyGeometry
): Readonly<{
	reserved: IssuanceUnsignedPhaseWidths;
	entered: IssuanceUnsignedPhaseWidths;
	final: IssuanceUnsignedPhaseWidths;
}> {
	assertDurableIssueScope(scope);
	issuanceRetirementImageBound(rows, scope.objectId);
	const hasEffect = Object.hasOwn(input, "planEffect");
	if (
		!isClosedDurableIssuanceRecord(input, [
			"kind",
			"authorSequence",
			"canonicalPreimageBytes",
			"digest",
			...(hasEffect ? ["planEffect", "exactCanonicalPlanBytes"] : []),
		]) ||
		input.kind !== "v3-issuance-pending-unsigned-1"
	)
		throw invalid();
	const captured = captureIssuanceNativeSignInput({
		scope,
		exactCanonicalUnsignedVertexBytes: input.canonicalPreimageBytes,
	});
	if (
		input.authorSequence !== captured.sequence ||
		!(input.digest instanceof Uint8Array) ||
		!issuanceRetirementBytesEqual(input.digest, captured.digest)
	)
		throw invalid();
	const planEffect = hasEffect ? copySettlementPlanEffect(input.planEffect) : undefined;
	if (hasEffect && (planEffect === undefined || !(input.exactCanonicalPlanBytes instanceof Uint8Array)))
		throw invalid();
	const pending = {
		kind: "v3-issuance-pending-unsigned-1",
		authorSequence: captured.sequence,
		canonicalPreimageBytes: captured.bytes,
		digest: captured.digest,
		...(planEffect === undefined ? {} : { planEffect, exactCanonicalPlanBytes: input.exactCanonicalPlanBytes }),
	};
	const existing = rows.lineages.find((l) => l.author === scope.author);
	const inherited = existing?.pendingUnsigned;
	if (inherited !== undefined) {
		const { incarnation, phase: _phase, ...actual } = captureIssuancePendingUnsignedIntent(inherited, scope);
		if (control === null || incarnation !== control.incarnation || !canonicalValuesEqual(actual, pending))
			throw invalid();
	}
	const originalControl = control === null ? null : captureIssuanceRetirementControl(control);
	if (originalControl !== null && originalControl.objectId !== scope.objectId) throw invalid();
	const initialRows =
		existing === undefined
			? {
					...rows,
					lineages: [...rows.lineages, { ...scope, next: 0, exhausted: false, prunedThroughAuthorSequence: null }],
				}
			: rows;
	const finalRows = unsignedFinalRows(initialRows, scope, pending);
	const finalSize = unsignedRowsWidth(finalRows);
	const unknown64 = 1 + unsignedVaruintWidth(64) + 64;
	const make = (phase: "reserved" | "entered" | "final"): IssuanceUnsignedPhaseWidths => {
		const actualPhase = phase === "reserved" ? (inherited?.phase ?? "reserved") : "entered";
		const intentWidth = unsignedRecordWidth(
			{ ...pending, phase: actualPhase },
			{ incarnation: originalControl === null ? unknown64 : canonicalWidth(originalControl.incarnation) }
		);
		const current = initialRows.lineages.find((l) => l.author === scope.author);
		if (current === undefined) throw invalid();
		const { pendingUnsigned: _pending, ...knownLineage } = current;
		const lineageWidths = (phase === "final" ? finalRows.lineages : initialRows.lineages).map((l) =>
			phase !== "final" && l.author === scope.author
				? unsignedRecordWidth(knownLineage, { pendingUnsigned: intentWidth })
				: canonicalWidth(l, unsignedEncodingLimits)
		);
		const issuedWidths = finalRows.issued.map((r, index) =>
			index === finalRows.issued.length - 1
				? unsignedRecordWidth(r, { signature: unknown64 })
				: canonicalWidth(r, unsignedEncodingLimits)
		);
		const selectedRows = phase === "final" ? finalRows : initialRows;
		const usedIssued =
			phase === "final" ? issuedWidths : rows.issued.map((r) => canonicalWidth(r, unsignedEncodingLimits));
		const outboxWidths = selectedRows.outbox.map((r) => canonicalWidth(r, unsignedEncodingLimits));
		const nativeMaterial =
			finalRows.issued.reduce((sum, row) => sum + row.canonicalPreimageBytes.byteLength + 96, 0) +
			(phase === "final" ? 0 : intentWidth);
		const planWidths = sourceCustodyPlanWidths(
			selectedRows.plans,
			scope,
			issuancePotentialSourceCustody(finalRows, scope, sourceCustody),
			sourceCustody,
			nativeMaterial
		).widths;
		const delta =
			(inherited === undefined ? 1 : 0) +
			(phase === "reserved" || inherited?.phase === "entered" ? 0 : 1) +
			(phase === "final" ? 1 : 0);
		const widths = unsignedNativePhaseWidths(
			lineageWidths,
			usedIssued,
			outboxWidths,
			planWidths,
			unsignedNativeControlWidth(originalControl, scope.objectId, delta)
		);
		if (sourceCustody === undefined && phase === "final" && widths.canonicalRowsBytes !== finalSize.logicalBytes)
			throw invalid();
		return checkSourceCustodyNativeWidths(widths, sourceCustody);
	};
	return Object.freeze({ reserved: make("reserved"), entered: make("entered"), final: make("final") });
}

/** Complete new material for the SQLite ordinary sign path after its charged
 * full entry image. That owner checks fresh same-connection currency at every
 * writer boundary and never reacquires/materializes whole history postimages.
 * The generic native census widths remain unchanged for other owners and for
 * future maintenance. This is a numerical bound, never native authorization. */
export function issuanceUnsignedOwnMaterialByteLength(
	rows: IssuanceRetirementRows,
	scope: DurableIssueScope,
	input: IssuanceUnsignedProspectiveIntent,
	control: DurableIssuanceRetirementControl | null
): number | undefined {
	if (input.planEffect !== undefined || rows.plans.length !== 0) return undefined;
	const phases = issuanceUnsignedPostimageWidths(rows, scope, input, control);
	const existing = rows.lineages.findIndex((row) => row.objectId === scope.objectId && row.author === scope.author);
	const lineageCount = rows.lineages.length + Number(existing < 0);
	const lineageIndex = existing < 0 ? rows.lineages.length : existing;
	const issuedIndex = lineageCount + rows.issued.length;
	const outboxIndex = lineageCount + rows.issued.length + 1 + rows.outbox.length;
	const widths = [
		phases.reserved.canonicalRowBytes[lineageIndex],
		phases.entered.canonicalRowBytes[lineageIndex],
		phases.final.canonicalRowBytes[lineageIndex],
		phases.final.canonicalRowBytes[issuedIndex],
		phases.final.canonicalRowBytes[outboxIndex],
		phases.reserved.encodedControlBytes,
		phases.entered.encodedControlBytes,
		phases.final.encodedControlBytes,
		// Entry, reserve-postimage, reserved-check, entered-postimage and
		// entered-check each acquire data_version and total_changes. Their ten
		// primitive values are neither predicted nor global monotone tokens.
		10 * canonicalWidth(Number.MAX_SAFE_INTEGER),
	];
	if (widths.some((width) => width === undefined || !Number.isSafeInteger(width) || width < 0)) return undefined;
	const total = (widths as number[]).reduce((sum, width) => sum + width, 0);
	return Number.isSafeInteger(total) ? total : undefined;
}

/**
 * Delta Q4a (packages/issuance-store/formal/issuance-row-width-carry.qnt): the ordinary capacity widths' row work.
 * calls: widths calls; rowsSeen: retained rows those calls sized; rowsDerived: rows whose per-row facts a call derived
 * itself (encode, classify, shape); imageEncodes: whole rows images encoded; crossChecked: debug-mode full derivations
 * compared with a remembered-facts answer (TS_DRP_DEBUG_QUOTE_STATE=1). Tests and diagnostics only; no authority.
 */
export const issuanceOrdinaryWidthWork = {
	calls: 0,
	rowsSeen: 0,
	rowsDerived: 0,
	imageEncodes: 0,
	crossChecked: 0,
	/** Delta Q4b: calls that ran the widths body (remembered facts or full), and calls answered whole. */
	bodies: 0,
	answersCarried: 0,
};

/** @returns Whether the D-Q debug cross-check is on (TS_DRP_DEBUG_QUOTE_STATE=1). */
function issuanceQuoteStateDebug(): boolean {
	const env = (globalThis as { process?: { env?: Record<string, string | undefined> } }).process?.env;
	return env?.TS_DRP_DEBUG_QUOTE_STATE === "1";
}

/** One census row's facts for the ordinary capacity widths, derived from its exact content (delta Q4a). */
interface IssuanceWidthRowFacts {
	/** The widths' own per-row width (lineage/issued: the row's canonical width; outbox: its published-state width). */
	readonly width: number;
	readonly shape: IssuanceUnsignedCanonicalShape;
	/** The census row encode's width (classification's running charge). */
	readonly charge: number;
	/** Issued rows: whether the preimage decodes for the row, and its decoded epoch. */
	readonly preimageDecodes: boolean;
	readonly epoch: number | undefined;
}
/** A remembered row: the exact content its facts were derived from (own data properties, in order). */
interface IssuanceWidthRowEntry {
	readonly prototype: object | null;
	readonly keys: readonly string[];
	readonly values: readonly unknown[];
	readonly facts: IssuanceWidthRowFacts;
}
// Remembered rows per (object, issuing author), most recently used last. Entries are keyed by row identity and answer
// only for identical content (the verified-once rule): any writer, any connection, a reopen or a drain is sound without
// invalidation; bounds only cap memory. Values never escape: a call reads numbers and shapes from them.
const issuanceWidthRowTables = new Map<string, Map<string, IssuanceWidthRowEntry>>();
const ISSUANCE_WIDTH_ROW_TABLES = 16;

/**
 * An outbox row's width in the ordinary capacity widths: its fields with the publish state at its published width.
 * @param row - A census outbox row.
 * @returns The width.
 */
function issuanceOutboxRowWidth(row: IssuanceRetirementRows["outbox"][number]): number {
	const { publishState: _publish, ...fields } = row;
	return unsignedRecordWidth(fields, { publishState: canonicalWidth("published") });
}

/**
 * A private copy of a flat row's content: its own enumerable string-keyed data properties, holding primitives or plain
 * Uint8Arrays.
 * @param row - A census row.
 * @returns The copy, or undefined when the row is not such a record (the call then derives in full).
 */
function issuanceWidthRowSnapshot(row: object): Omit<IssuanceWidthRowEntry, "facts"> | undefined {
	const prototype = Object.getPrototypeOf(row) as object | null;
	if (prototype !== Object.prototype && prototype !== null) return undefined;
	const own = Reflect.ownKeys(row),
		keys: string[] = [],
		values: unknown[] = [];
	for (const key of own) {
		if (typeof key !== "string") return undefined;
		const descriptor = Object.getOwnPropertyDescriptor(row, key);
		if (descriptor === undefined || descriptor.enumerable !== true || !Object.hasOwn(descriptor, "value"))
			return undefined;
		const value: unknown = descriptor.value;
		if (value instanceof Uint8Array) {
			if (Object.getPrototypeOf(value) !== Uint8Array.prototype) return undefined;
			values.push(value.slice());
		} else if (value === null || typeof value === "string" || typeof value === "number" || typeof value === "boolean")
			values.push(value);
		else return undefined;
		keys.push(key);
	}
	return { prototype, keys, values };
}

/**
 * Whether a row's content is exactly the remembered content: same prototype, own keys in order, equal values (bytes by
 * value, primitives by Object.is).
 * @param row - A census row.
 * @param entry - The remembered entry for the row's identity.
 * @returns Whether the entry's facts are the row's facts.
 */
function issuanceWidthRowContentEqual(row: object, entry: IssuanceWidthRowEntry): boolean {
	if (Object.getPrototypeOf(row) !== entry.prototype) return false;
	const own = Reflect.ownKeys(row);
	if (own.length !== entry.keys.length) return false;
	for (let index = 0; index < own.length; index++) {
		const key = own[index];
		if (key !== entry.keys[index]) return false;
		const descriptor = Object.getOwnPropertyDescriptor(row, key as string);
		if (descriptor === undefined || descriptor.enumerable !== true || !Object.hasOwn(descriptor, "value")) return false;
		const value: unknown = descriptor.value,
			remembered = entry.values[index];
		if (remembered instanceof Uint8Array) {
			if (
				!(value instanceof Uint8Array) ||
				Object.getPrototypeOf(value) !== Uint8Array.prototype ||
				!issuanceExactBytesEqual(value, remembered)
			)
				return false;
		} else if (!Object.is(value, remembered)) return false;
	}
	return true;
}

/**
 * The facts of one row, by the same expressions the full derivation evaluates.
 * @param kind - The row's kind.
 * @param row - A census row.
 * @returns The row's facts. Throws where those expressions throw.
 */
function deriveIssuanceWidthRowFacts(kind: "lineage" | "issued" | "outbox", row: object): IssuanceWidthRowFacts {
	const charge = canonicalWidth(row, ISSUANCE_RETIREMENT_ROW_LIMITS);
	const width =
		kind === "outbox"
			? issuanceOutboxRowWidth(row as IssuanceRetirementRows["outbox"][number])
			: canonicalWidth(row, unsignedEncodingLimits);
	const shape = unsignedCanonicalShape(row);
	if (kind !== "issued") return Object.freeze({ width, shape, charge, preimageDecodes: false, epoch: undefined });
	const issued = row as IssuanceRetirementRows["issued"][number];
	const decoded = decodeDurableIssuancePreimage(issued.canonicalPreimageBytes, issued, issued.authorSequence);
	return Object.freeze({ width, shape, charge, preimageDecodes: Boolean(decoded), epoch: decoded?.epoch });
}

/** One call's census row facts: by row object, in census order (delta Q4b), the rows derived, and the table's key. */
type IssuanceCarriedWidthRows = Readonly<{
	facts: ReadonlyMap<object, IssuanceWidthRowFacts>;
	derived: number;
	sequence: readonly IssuanceWidthRowFacts[];
	tableKey: string;
}>;

/**
 * The census rows' width facts for one widths call, reusing every row whose content equals its remembered entry and
 * deriving only the others (delta Q4a; issuance-row-width-carry.qnt). It answers only when the full derivation's
 * census classification (issuanceRetirementImage: row bound, per-row encodes and running charge, object scope,
 * lineage counts, issued/outbox pairing, preimage decoding, plans) and its whole-image encode would both pass;
 * otherwise undefined, and the call takes the full derivation, which then refuses exactly as before.
 * @param rows - The census rows the call sizes.
 * @param scope - The issuing scope.
 * @returns Each row's facts by row object, and how many rows this call derived (plans always derive), or undefined.
 */
function carriedIssuanceWidthRowFacts(
	rows: IssuanceRetirementRows,
	scope: DurableIssueScope
): IssuanceCarriedWidthRows | undefined {
	if (!issuanceRetirementRowsRecordPlain(rows)) return undefined;
	const { lineages, issued, outbox, plans } = rows,
		objectId = scope.objectId;
	if (lineages.length + issued.length + outbox.length + plans.length > ISSUANCE_RETIREMENT_LIMITS.maxRows)
		return undefined;
	const tableKey = `${String(objectId.length)}:${objectId}${scope.author}`;
	const table = issuanceWidthRowTables.get(tableKey) ?? new Map<string, IssuanceWidthRowEntry>();
	issuanceWidthRowTables.delete(tableKey);
	issuanceWidthRowTables.set(tableKey, table);
	for (const key of issuanceWidthRowTables.keys()) {
		if (issuanceWidthRowTables.size <= ISSUANCE_WIDTH_ROW_TABLES) break;
		issuanceWidthRowTables.delete(key);
	}
	const facts = new Map<object, IssuanceWidthRowFacts>(),
		seen = new Set<string>(),
		sequence: IssuanceWidthRowFacts[] = [];
	let derived = 0,
		charge = 0;
	const visit = (kind: "lineage" | "issued" | "outbox", row: unknown): boolean => {
		if (row === null || typeof row !== "object" || facts.has(row)) return false;
		const { author, authorSequence } = row as { author?: unknown; authorSequence?: unknown };
		if (typeof author !== "string" || (kind !== "lineage" && !Number.isSafeInteger(authorSequence))) return false;
		const identity =
			kind === "lineage"
				? `l${String(author.length)}:${author}`
				: `${kind === "issued" ? "i" : "o"}${String(author.length)}:${author}:${String(authorSequence)}`;
		if (seen.has(identity)) return false;
		seen.add(identity);
		const entry = table.get(identity);
		let rowFacts: IssuanceWidthRowFacts;
		if (entry !== undefined && issuanceWidthRowContentEqual(row, entry)) rowFacts = entry.facts;
		else {
			const snapshot = issuanceWidthRowSnapshot(row);
			if (snapshot === undefined) return false;
			try {
				rowFacts = deriveIssuanceWidthRowFacts(kind, row);
			} catch {
				return false;
			}
			table.set(identity, Object.freeze({ ...snapshot, facts: rowFacts }));
			derived++;
		}
		facts.set(row, rowFacts);
		sequence.push(rowFacts);
		charge += rowFacts.charge;
		return true;
	};
	for (const row of lineages) if (!visit("lineage", row)) return undefined;
	for (const row of issued) if (!visit("issued", row)) return undefined;
	for (const row of outbox) if (!visit("outbox", row)) return undefined;
	if (table.size !== seen.size) for (const key of [...table.keys()]) if (!seen.has(key)) table.delete(key);
	// Plans are few and nested: each derives in full (its census encode, within the whole image's depth).
	try {
		for (const plan of plans) charge += canonicalWidth(plan, { ...ISSUANCE_RETIREMENT_ROW_LIMITS, maxDepth: 14 });
	} catch {
		return undefined;
	}
	if (
		charge > ISSUANCE_RETIREMENT_LIMITS.maxBytes ||
		issuanceRetirementImageWidth(rows, charge) > ISSUANCE_RETIREMENT_LIMITS.maxBytes
	)
		return undefined;
	// Classification, by the census's own checks over the same rows (each identity occurs once per kind above).
	if (
		lineages.some((l) => l.objectId !== objectId) ||
		issued.some((r) => r.objectId !== objectId) ||
		outbox.some((r) => r.objectId !== objectId) ||
		plans.some((p) => p.scope.objectId !== objectId)
	)
		return undefined;
	const issuedBy = new Map<string, number>(),
		outboxBy = new Map<string, number>();
	const lineageBy = new Map<string, IssuanceRetirementRows["lineages"][number]>();
	const outboxAt = new Map<string, IssuanceRetirementRows["outbox"][number]>();
	const issuedAt = new Map<string, IssuanceRetirementRows["issued"][number]>();
	const address = (author: string, sequence: number): string =>
		`${String(author.length)}:${author}:${String(sequence)}`;
	for (const r of issued) {
		issuedBy.set(r.author, (issuedBy.get(r.author) ?? 0) + 1);
		issuedAt.set(address(r.author, r.authorSequence), r);
	}
	for (const o of outbox) {
		outboxBy.set(o.author, (outboxBy.get(o.author) ?? 0) + 1);
		outboxAt.set(address(o.author, o.authorSequence), o);
	}
	for (const l of lineages) {
		if (l.pendingUnsigned !== undefined) return undefined;
		lineageBy.set(l.author, l);
		const effectiveNext = l.sequenceBlockIssuedThrough ?? l.next;
		const gapCount = l.sequenceBlockGapCount ?? 0;
		const count =
			effectiveNext +
			(l.exhausted ? 1 : 0) -
			(l.prunedThroughAuthorSequence === null ? 0 : l.prunedThroughAuthorSequence + 1) -
			gapCount;
		const held = issuedBy.get(l.author) ?? 0;
		if (count !== held || (outboxBy.get(l.author) ?? 0) !== held) return undefined;
	}
	for (const r of issued) {
		const l = lineageBy.get(r.author),
			out = outboxAt.get(address(r.author, r.authorSequence));
		if (
			!l ||
			!out ||
			!durableIssuanceLineageConsumed(l, r.authorSequence) ||
			durableIssuanceAddressIsPruned(l.prunedThroughAuthorSequence, r.authorSequence) ||
			!issuanceRetirementBytesEqual(r.digest, out.digest) ||
			facts.get(r)?.preimageDecodes !== true
		)
			return undefined;
	}
	try {
		classifyIssuanceRetirementPlans(
			plans,
			objectId,
			(author) => lineageBy.get(author),
			(author, sequence) => (Number.isSafeInteger(sequence) ? issuedAt.get(address(author, sequence)) : undefined)
		);
	} catch {
		return undefined;
	}
	return { facts, derived: derived + plans.length, sequence, tableKey };
}

/** An exact private copy of a small input value (delta Q4b): primitives, plain bytes, plain records and arrays. */
type IssuanceExactInput =
	| Readonly<{ kind: "value"; value: unknown }>
	| Readonly<{ kind: "bytes"; bytes: Uint8Array }>
	| Readonly<{
			kind: "record";
			prototype: object | null;
			keys: readonly string[];
			enumerable: readonly boolean[];
			children: readonly IssuanceExactInput[];
	  }>;
const ISSUANCE_EXACT_INPUT_DEPTH = 16;

/**
 * A private copy of a value's exact content: every own property (enumerable or not) in order, by value.
 * @param value - A widths input field.
 * @param depth - Nesting so far.
 * @param skip - A top-level key whose value is not copied (the census rows, keyed by their facts instead).
 * @returns The copy, or undefined when the value is outside this domain (the call then runs the body).
 */
function issuanceExactInputSnapshot(value: unknown, depth: number, skip?: string): IssuanceExactInput | undefined {
	if (value === null || (typeof value !== "object" && typeof value !== "function"))
		return Object.freeze({ kind: "value", value });
	if (typeof value === "function" || depth > ISSUANCE_EXACT_INPUT_DEPTH) return undefined;
	if (value instanceof Uint8Array)
		return Object.getPrototypeOf(value) === Uint8Array.prototype
			? Object.freeze({ kind: "bytes", bytes: value.slice() })
			: undefined;
	const prototype = Object.getPrototypeOf(value) as object | null;
	if (prototype !== Object.prototype && prototype !== null && prototype !== Array.prototype) return undefined;
	const keys: string[] = [],
		enumerable: boolean[] = [],
		children: IssuanceExactInput[] = [];
	for (const key of Reflect.ownKeys(value)) {
		if (typeof key !== "string") return undefined;
		const descriptor = Object.getOwnPropertyDescriptor(value, key);
		if (descriptor === undefined || !Object.hasOwn(descriptor, "value")) return undefined;
		const child: IssuanceExactInput | undefined =
			depth === 0 && key === skip
				? Object.freeze({ kind: "value", value: undefined })
				: issuanceExactInputSnapshot(descriptor.value, depth + 1);
		if (child === undefined) return undefined;
		keys.push(key);
		enumerable.push(descriptor.enumerable === true);
		children.push(child);
	}
	return Object.freeze({ kind: "record", prototype, keys, enumerable, children });
}

/**
 * Whether a value's content is exactly a remembered copy's (as {@link issuanceExactInputSnapshot} reads it).
 * @param value - A widths input field.
 * @param copy - The remembered copy.
 * @param depth - Nesting so far.
 * @param skip - The top-level key not compared.
 * @returns Whether they are equal.
 */
function issuanceExactInputEqual(value: unknown, copy: IssuanceExactInput, depth: number, skip?: string): boolean {
	if (copy.kind === "value") return Object.is(value, copy.value);
	if (copy.kind === "bytes")
		return (
			value instanceof Uint8Array &&
			Object.getPrototypeOf(value) === Uint8Array.prototype &&
			issuanceExactBytesEqual(value, copy.bytes)
		);
	if (value === null || typeof value !== "object" || Object.getPrototypeOf(value) !== copy.prototype) return false;
	const own = Reflect.ownKeys(value);
	if (own.length !== copy.keys.length) return false;
	for (let index = 0; index < own.length; index++) {
		const key = own[index];
		if (key !== copy.keys[index]) return false;
		const descriptor = Object.getOwnPropertyDescriptor(value, key as string);
		const child = copy.children[index];
		if (
			descriptor === undefined ||
			child === undefined ||
			!Object.hasOwn(descriptor, "value") ||
			(descriptor.enumerable === true) !== copy.enumerable[index]
		)
			return false;
		if (!(depth === 0 && key === skip) && !issuanceExactInputEqual(descriptor.value, child, depth + 1)) return false;
	}
	return true;
}

/**
 * Whether a widths answer is immutable all the way down (only such an answer is remembered and returned again).
 * @param value - The answer or one of its parts.
 * @returns Whether every object in it is frozen.
 */
function issuanceDeepFrozen(value: unknown): boolean {
	if (value === null || typeof value !== "object") return true;
	return Object.isFrozen(value) && Object.values(value).every(issuanceDeepFrozen);
}

/** A remembered whole widths answer and the exact input it was computed from (delta Q4b). */
interface IssuanceWidthAnswerEntry {
	/** The census rows' facts values in census order (Q4a: a facts value is reused only for identical row content). */
	readonly sequence: readonly IssuanceWidthRowFacts[];
	/** The plans, exactly. */
	readonly plans: IssuanceExactInput;
	/** Every other input field, exactly (the rows key's value excepted). */
	readonly input: IssuanceExactInput;
	readonly answer: ReturnType<typeof issuanceOrdinaryWidthsBody>;
}
// One remembered answer per (object, issuing author) table; evicted with its table.
const issuanceWidthAnswers = new Map<string, IssuanceWidthAnswerEntry>();

/**
 * Positive scalar capacity for a finite ordinary-work rectangle (see {@link issuanceOrdinaryWidthsBody}). Each call
 * reuses the per-row facts of every census row whose content equals the row it remembered from an earlier call and
 * derives only the others (delta Q4a, D-Q; issuance-row-width-carry.qnt): the same numbers by the same expressions,
 * and the same refusals (any census or row the remembered path cannot answer, and any throw on it, take the full
 * derivation). When the whole input is identical to the previous call's for the same issuing author (the census rows in
 * order with identical content, the plans and every other field by exact content), the call returns the answer it
 * remembered without running the body again (delta Q4b; issuance-widths-answer-carry.qnt). TS_DRP_DEBUG_QUOTE_STATE=1
 * also runs the full derivation and refuses on any difference.
 * @param input - As {@link issuanceOrdinaryWidthsBody}.
 * @returns The widths, number for number those of the full derivation.
 */
export function issuanceOrdinaryFinishingCapacityWidths(
	input: Parameters<typeof issuanceOrdinaryWidthsBody>[0]
): ReturnType<typeof issuanceOrdinaryWidthsBody> {
	const work = issuanceOrdinaryWidthWork;
	const rows = (input as { rows?: Partial<IssuanceRetirementRows> } | null)?.rows;
	const retained = [rows?.lineages, rows?.issued, rows?.outbox, rows?.plans].reduce(
		(sum, list) => sum + (Array.isArray(list) ? list.length : 0),
		0
	);
	work.calls++;
	work.rowsSeen += retained;
	const full = (): ReturnType<typeof issuanceOrdinaryWidthsBody> => {
		work.rowsDerived += retained;
		work.imageEncodes++;
		work.bodies++;
		return issuanceOrdinaryWidthsBody(input, undefined);
	};
	let carried: ReturnType<typeof carriedIssuanceWidthRowFacts>;
	try {
		carried =
			input !== null &&
			typeof input === "object" &&
			input.scope !== null &&
			typeof input.scope === "object" &&
			typeof input.scope.objectId === "string" &&
			typeof input.scope.author === "string" &&
			rows !== undefined
				? carriedIssuanceWidthRowFacts(input.rows, input.scope)
				: undefined;
	} catch {
		carried = undefined;
	}
	if (carried === undefined) return full();
	for (const key of [...issuanceWidthAnswers.keys()])
		if (!issuanceWidthRowTables.has(key)) issuanceWidthAnswers.delete(key);
	// Delta Q4b (issuance-widths-answer-carry.qnt): the remembered answer, only for an identical input.
	const remembered = issuanceWidthAnswers.get(carried.tableKey);
	let answer: ReturnType<typeof issuanceOrdinaryWidthsBody>;
	if (
		remembered !== undefined &&
		remembered.sequence.length === carried.sequence.length &&
		remembered.sequence.every((facts, index) => facts === carried.sequence[index]) &&
		issuanceExactInputEqual(input.rows.plans, remembered.plans, 1) &&
		issuanceExactInputEqual(input, remembered.input, 0, "rows")
	) {
		answer = remembered.answer;
		work.answersCarried++;
	} else {
		issuanceWidthAnswers.delete(carried.tableKey);
		try {
			work.bodies++;
			answer = issuanceOrdinaryWidthsBody(input, carried.facts);
		} catch {
			return full();
		}
		const plans = issuanceExactInputSnapshot(input.rows.plans, 1),
			exact = issuanceExactInputSnapshot(input, 0, "rows");
		if (plans !== undefined && exact !== undefined && issuanceDeepFrozen(answer))
			issuanceWidthAnswers.set(
				carried.tableKey,
				Object.freeze({ sequence: carried.sequence, plans, input: exact, answer })
			);
	}
	work.rowsDerived += carried.derived;
	if (issuanceQuoteStateDebug()) {
		work.crossChecked++;
		let reference: Uint8Array | undefined;
		try {
			reference = encodeCanonical(issuanceOrdinaryWidthsBody(input, undefined));
		} catch {
			reference = undefined;
		}
		if (reference === undefined || !issuanceExactBytesEqual(reference, encodeCanonical(answer)))
			throw issuanceRetirementRefusal("native issuance carried widths diverged from a full derivation");
	}
	return answer;
}

/**
 * Positive scalar capacity for a finite ordinary-work rectangle in this SAME
 * codec. This does not prepare an unsigned intent, merge a plan, authenticate a
 * frontier, or reserve a proof book. The caller must independently prove the
 * terminal-plan/one-successor-fence law and compare fresh native source rows.
 *
 * All original PRE rows remain in every bound. Additional known-width rows are
 * UNKNOWN occurrences, including their preimage, digest and signature leaves;
 * no signature bytes, digest, native identity or future row is constructed.
 * The complete row/count/record codec limits remain unchanged. A pending phase
 * retains the complete final-row allowance as well as its full unsigned intent:
 * this positive overlap is intentional, never identity or refund credit.
 */
function issuanceOrdinaryWidthsBody(
	input: Readonly<{
		rows: IssuanceRetirementRows;
		scope: DurableIssueScope;
		control: DurableIssuanceRetirementControl | null;
		maxAdditionalCurrentIssued: number;
		maxCanonicalPreimageByteLength: number;
		/** Current ordinary leaves may have a tighter enforced bound than a future
		 * fence. This affects only currentAdmission below, never successor widths. */
		maxOrdinaryPreimageByteLength?: number;
		/** Optional aggregate RAW PRE byte ceiling for these additional ordinary
		 * local issues, independently enforced by the admission owner. Each leaf
		 * remains bounded above by maxCanonicalPreimageByteLength. This numerical
		 * budget is not a reservation, paid proof credit or a sender estimate. */
		maxAdditionalCurrentPreimageBytes?: number;
		/** Existing NONE constructor has no successor fence or plan. */
		successorFenceCount?: 0 | 1;
		/** Fence-shaped issued/outbox pairs and custody sources reserved in the
		 * successor phases beyond the one successor fence above: the later epochs'
		 * mandatory fences that are issued while this work is still retained.
		 * Requires the one successor fence. Zero for the fence itself. */
		adoptionReserveFenceCount?: 0 | 1 | 2;
		/** Named future custody-plan alternative; leaves existing phase defaults exact. */
		sourceCustody?: IssuanceSourceCustodyGeometry;
	}>,
	/** Delta Q4a: each census row's facts, from rows whose content equals what was remembered; undefined derives in full. */
	carried: ReadonlyMap<object, IssuanceWidthRowFacts> | undefined
): Readonly<{
	ordinaryPending: IssuanceUnsignedPhaseWidths;
	ordinaryFinal: IssuanceUnsignedPhaseWidths;
	successorPending: IssuanceUnsignedPhaseWidths;
	successorFinal: IssuanceUnsignedPhaseWidths;
	/** Live nativeIssuance census observed during a same-epoch ordinary suffix
	 * (rows.plans without hypothetical post-close sourceCustody growth). */
	observedNativeCensusBytes: number;
	/** A current issue is INCLUDED in maxAdditionalCurrentIssued: its pending
	 * phase has N-1 committed pairs, not N pairs plus an extra intent. Only
	 * aggregate numerical widths escape; these are not candidate/native rows. */
	currentAdmission: Readonly<{
		pendingNativeCensusByteLength: number | null;
		finalNativeCensusByteLength: number;
		additionalIssuedByteLength: number;
	}>;
	nativeImageByteLength: number;
	nativeImageShape: IssuanceUnsignedCanonicalShape;
	/** Complete native ROWS expansion, under native depth16/items131072.
	 * The caller must separately enforce its whole proof's depth/item bounds. */
	canonicalRowsShape: Readonly<
		Record<"ordinaryPending" | "ordinaryFinal" | "successorPending" | "successorFinal", IssuanceUnsignedCanonicalShape>
	>;
	planRewriteResource?: Readonly<{ byteLength: number; items: number; maxDepth: number }>;
}> {
	if (
		!isClosedDurableIssuanceRecord(input, [
			"rows",
			"scope",
			"control",
			"maxAdditionalCurrentIssued",
			"maxCanonicalPreimageByteLength",
			...(Object.hasOwn(input, "maxOrdinaryPreimageByteLength") ? ["maxOrdinaryPreimageByteLength"] : []),
			...(Object.hasOwn(input, "maxAdditionalCurrentPreimageBytes") ? ["maxAdditionalCurrentPreimageBytes"] : []),
			...(Object.hasOwn(input, "sourceCustody") ? ["sourceCustody"] : []),
			...(Object.hasOwn(input, "successorFenceCount") ? ["successorFenceCount"] : []),
			...(Object.hasOwn(input, "adoptionReserveFenceCount") ? ["adoptionReserveFenceCount"] : []),
		])
	)
		throw invalid();
	assertDurableIssueScope(input.scope);
	// The remembered path already proved the census classification and whole-image encode would pass.
	if (carried === undefined) issuanceRetirementImageBound(input.rows, input.scope.objectId);
	const count = input.maxAdditionalCurrentIssued,
		preimage = input.maxCanonicalPreimageByteLength;
	const ordinaryPreimage = input.maxOrdinaryPreimageByteLength ?? preimage;
	const fenceCount = input.successorFenceCount ?? 1;
	const reserveCount = input.adoptionReserveFenceCount ?? 0;
	if (
		!Number.isSafeInteger(count) ||
		count < 0 ||
		count > ISSUANCE_RETIREMENT_LIMITS.maxRows ||
		!Number.isSafeInteger(preimage) ||
		preimage < 1 ||
		preimage > ISSUANCE_RETIREMENT_LIMITS.maxBytes ||
		!Number.isSafeInteger(ordinaryPreimage) ||
		ordinaryPreimage < 1 ||
		ordinaryPreimage > preimage ||
		(fenceCount !== 0 && fenceCount !== 1) ||
		(reserveCount !== 0 && reserveCount !== 1 && reserveCount !== 2) ||
		(reserveCount !== 0 && fenceCount !== 1)
	)
		throw invalid();
	const aggregatePreimageBytes = Object.hasOwn(input, "maxAdditionalCurrentPreimageBytes")
		? input.maxAdditionalCurrentPreimageBytes
		: count * ordinaryPreimage;
	if (
		aggregatePreimageBytes === undefined ||
		!Number.isSafeInteger(aggregatePreimageBytes) ||
		aggregatePreimageBytes < count ||
		aggregatePreimageBytes > count * ordinaryPreimage ||
		(count === 0 && aggregatePreimageBytes !== 0)
	)
		throw invalid();
	const { rows, scope } = input;
	const control = input.control === null ? null : captureIssuanceRetirementControl(input.control);
	if (control !== null && (control.objectId !== scope.objectId || control.active !== null)) throw invalid();
	if (rows.lineages.some((row) => row.pendingUnsigned !== undefined) || (fenceCount === 0 && rows.plans.length !== 0))
		throw invalid();
	const lineage = rows.lineages.find((row) => row.author === scope.author);
	if (
		lineage !== undefined &&
		(lineage.exhausted || lineage.next > Number.MAX_SAFE_INTEGER - count - fenceCount - reserveCount - 1)
	)
		throw invalid();
	const bytesWidth = (length: number): number => 1 + unsignedVaruintWidth(length) + length;
	const digestWidth = bytesWidth(32),
		signatureWidth = bytesWidth(64),
		preimageWidth = bytesWidth(preimage);
	const integerWidth = canonicalWidth(Number.MAX_SAFE_INTEGER);
	const nativeControl =
		control === null
			? {
					kind: "v3-issuance-retirement-control-1",
					objectId: scope.objectId,
					sequence: 0,
					active: null,
					completed: null,
				}
			: ((): Omit<DurableIssuanceRetirementControl, "revision"> => {
					const { revision: _revision, ...fields } = control;
					return fields;
				})();
	const encodedControlBytes = unsignedRecordWidth(nativeControl, {
		revision: integerWidth,
		...(control === null ? { incarnation: signatureWidth } : {}),
	});
	// Each real ordinary job has reserve/enter/commit/publication mutations;
	// a genuine successor merge/reserve/enter/commit/publication adds five. NONE
	// has no such job, plan, or added row. This is only
	// the issuer counter component; the composer still proves other owners'
	// complete finite maintenance horizons and their counter currency.
	const delta =
		count * 4 + (fenceCount + reserveCount) * 5 + rows.outbox.filter((row) => row.publishState === "pending").length;
	if (!Number.isSafeInteger(delta) || (control !== null && control.revision > Number.MAX_SAFE_INTEGER - delta))
		throw invalid();
	// Original reserve creates the absent lineage at ordinal zero. Only its
	// field geometry is represented here; no row, reservation or ordinal exists.
	const lineageFields =
		lineage === undefined
			? { ...scope, exhausted: false, prunedThroughAuthorSequence: null }
			: (({
					next: _next,
					pendingUnsigned: _pending,
					...fields
				}): Omit<IssuanceRetirementRows["lineages"][number], "next" | "pendingUnsigned"> => fields)(lineage);
	const lineageIndex = lineage === undefined ? rows.lineages.length : rows.lineages.indexOf(lineage);
	const lineageWidths = rows.lineages.map((row) =>
		row === lineage
			? unsignedRecordWidth(lineageFields, { next: integerWidth })
			: (carried?.get(row)?.width ?? canonicalWidth(row, unsignedEncodingLimits))
	);
	if (lineage === undefined) lineageWidths.push(unsignedRecordWidth(lineageFields, { next: integerWidth }));
	const rowWidth = unsignedRecordWidth(
		{ ...scope },
		{
			authorSequence: integerWidth,
			canonicalPreimageBytes: preimageWidth,
			digest: digestWidth,
			signature: signatureWidth,
		}
	);
	const outboxWidth = unsignedRecordWidth(
		{ ...scope, publishState: "published" },
		{
			authorSequence: integerWidth,
			digest: digestWidth,
		}
	);
	const issued = rows.issued.map((row) => carried?.get(row)?.width ?? canonicalWidth(row, unsignedEncodingLimits));
	const outbox = rows.outbox.map((row) => carried?.get(row)?.width ?? issuanceOutboxRowWidth(row));
	// Only the SUM of these numerical widths enters the native ARRAY encoder.
	// Keep the full maximum per-BYTES tag/count header at every row, but count
	// the jointly bounded RAW payload only once. Allocation among numeric slots
	// carries no row identity or equality claim. Pending/fence overlap below is
	// deliberately still charged at its complete independent maximum.
	const payloadPerRow = count === 0 ? 0 : Math.floor(aggregatePreimageBytes / count);
	const payloadRemainder = count === 0 ? 0 : aggregatePreimageBytes % count;
	for (let index = 0; index < count; index++) {
		issued.push(rowWidth - preimage + payloadPerRow + Number(index < payloadRemainder));
		outbox.push(outboxWidth);
	}
	const intentWidth = unsignedRecordWidth(
		{ kind: "v3-issuance-pending-unsigned-1", phase: "reserved" },
		{
			authorSequence: integerWidth,
			canonicalPreimageBytes: preimageWidth,
			digest: digestWidth,
			incarnation: control === null ? signatureWidth : canonicalWidth(control.incarnation),
		}
	);
	const potentialSources = issuancePotentialSourceCustody(
		rows,
		scope,
		input.sourceCustody,
		carried === undefined
			? undefined
			: (row): number | undefined => {
					const known = carried.get(row);
					return known !== undefined
						? known.epoch
						: decodeDurableIssuancePreimage(row.canonicalPreimageBytes, row, row.authorSequence)?.epoch;
				}
	);
	const custodySourceCount = potentialSources.count + count;
	const handBackOperationBytes = Math.max(potentialSources.maxPreimageByteLength, preimage);
	const custody = sourceCustodyPlanWidths(
		rows.plans,
		scope,
		{ count: custodySourceCount, maxPreimageByteLength: handBackOperationBytes },
		input.sourceCustody,
		rows.issued.reduce((sum, row) => sum + row.canonicalPreimageBytes.byteLength + 96, 0) +
			aggregatePreimageBytes +
			count * 96 +
			intentWidth
	);
	const plans = custody.widths;
	const pendingLineages = lineageWidths.map((width, index) =>
		index === lineageIndex
			? unsignedRecordWidth(lineageFields, { next: integerWidth, pendingUnsigned: intentWidth })
			: width
	);
	const ordinaryPending = unsignedNativePhaseWidths(pendingLineages, issued, outbox, plans, encodedControlBytes);
	const ordinaryFinal = unsignedNativePhaseWidths(lineageWidths, issued, outbox, plans, encodedControlBytes);
	// The genuine room constructor may reset an existing fence before the next
	// epoch. Keep the complete original entries and bound revision/fence scalar
	// widths together; no independent entry selection or terminality is inferred.
	const ownPlan = rows.plans.find((row) => row.scope.author === scope.author);
	let successorPlan: ReturnType<typeof issuanceOrdinarySuccessorPlanResourceForSizing> | undefined;
	let successorPlans = plans;
	let successorIssued = issued,
		successorOutbox = outbox,
		fencePendingLineages = lineageWidths;
	if (fenceCount === 1) {
		// Absence is an original room plan birth, not a fabricated native plan.
		// Only numerical fields leave this owner; the runtime still must prove
		// the original room preview/frontier before using the one-fence domain.
		successorPlan = issuanceOrdinarySuccessorPlanResourceForSizing(scope, ownPlan ?? null);
		const custodyPlan =
			input.sourceCustody === undefined
				? undefined
				: issuanceSourceCustodyPlanResourceForSizing(
						scope,
						ownPlan ?? null,
						custodySourceCount + fenceCount + reserveCount,
						input.sourceCustody,
						handBackOperationBytes
					);
		const fencePlanWidth = Math.max(successorPlan.byteLength, custodyPlan?.byteLength ?? 0);
		successorPlans =
			ownPlan === undefined
				? [...plans, fencePlanWidth]
				: plans.map((width, index) => (rows.plans[index] === ownPlan ? fencePlanWidth : width));
		// The custody alternative already contains the absent own plan slot.
		if (ownPlan === undefined && input.sourceCustody !== undefined)
			successorPlans = [...plans.slice(0, -1), fencePlanWidth];
		successorIssued = [...issued, rowWidth, ...Array.from({ length: reserveCount }, () => rowWidth)];
		successorOutbox = [...outbox, outboxWidth, ...Array.from({ length: reserveCount }, () => outboxWidth)];
		const fenceIntentWidth = unsignedRecordWidth(
			{ kind: "v3-issuance-pending-unsigned-1", phase: "reserved", planEffect: { kind: "fence" } },
			{
				authorSequence: integerWidth,
				canonicalPreimageBytes: preimageWidth,
				digest: digestWidth,
				incarnation: control === null ? signatureWidth : canonicalWidth(control.incarnation),
				exactCanonicalPlanBytes: bytesWidth(fencePlanWidth),
			}
		);
		if (input.sourceCustody !== undefined)
			sourceCustodyPlanWidths(
				rows.plans,
				scope,
				{ count: custodySourceCount + fenceCount + reserveCount, maxPreimageByteLength: handBackOperationBytes },
				input.sourceCustody,
				rows.issued.reduce((sum, row) => sum + row.canonicalPreimageBytes.byteLength + 96, 0) +
					aggregatePreimageBytes +
					count * 96 +
					(1 + reserveCount) * (preimage + 96) +
					fenceIntentWidth
			);
		fencePendingLineages = lineageWidths.map((width, index) =>
			index === lineageIndex
				? unsignedRecordWidth(lineageFields, { next: integerWidth, pendingUnsigned: fenceIntentWidth })
				: width
		);
	}
	const successorPending = unsignedNativePhaseWidths(
		fencePendingLineages,
		successorIssued,
		successorOutbox,
		successorPlans,
		encodedControlBytes
	);
	const successorFinal = unsignedNativePhaseWidths(
		lineageWidths,
		successorIssued,
		successorOutbox,
		successorPlans,
		encodedControlBytes
	);
	// Derive item/depth growth from the SAME complete row field owners above,
	// not a per-byte estimate. Issued/outbox records cost 25+21 decoder items
	// (keys and collection edges included); their ARRAY edges add two more.
	// Intent/plan fields preserve whole correlated expansion.
	const leaf = Object.freeze({ items: 1, maxDepth: 0 });
	const rowShape = unsignedRecordShape(
		{ ...scope },
		{ authorSequence: leaf, canonicalPreimageBytes: leaf, digest: leaf, signature: leaf }
	);
	const outboxShape = unsignedRecordShape(
		{ ...scope, publishState: "published" },
		{
			authorSequence: leaf,
			digest: leaf,
		}
	);
	const intentShape = unsignedRecordShape(
		{ kind: "v3-issuance-pending-unsigned-1", phase: "reserved" },
		{
			authorSequence: leaf,
			canonicalPreimageBytes: leaf,
			digest: leaf,
			incarnation: leaf,
		}
	);
	const fenceIntentShape = unsignedRecordShape(
		{ kind: "v3-issuance-pending-unsigned-1", phase: "reserved", planEffect: { kind: "fence" } },
		{
			authorSequence: leaf,
			canonicalPreimageBytes: leaf,
			digest: leaf,
			incarnation: leaf,
			exactCanonicalPlanBytes: leaf,
		}
	);
	const finalLineageShapes = rows.lineages.map((row) =>
		row === lineage
			? unsignedRecordShape(lineageFields, { next: leaf })
			: (carried?.get(row)?.shape ?? unsignedCanonicalShape(row))
	);
	if (lineage === undefined) finalLineageShapes.push(unsignedRecordShape(lineageFields, { next: leaf }));
	const pendingLineageShapes = finalLineageShapes.map((shape, index) =>
		index === lineageIndex ? unsignedRecordShape(lineageFields, { next: leaf, pendingUnsigned: intentShape }) : shape
	);
	const fenceLineageShapes = finalLineageShapes.map((shape, index) =>
		fenceCount === 1 && index === lineageIndex
			? unsignedRecordShape(lineageFields, { next: leaf, pendingUnsigned: fenceIntentShape })
			: shape
	);
	const issuedShapes = [
		...rows.issued.map((row) => carried?.get(row)?.shape ?? unsignedCanonicalShape(row)),
		...Array.from({ length: count }, () => rowShape),
	];
	const outboxShapes = [
		...rows.outbox.map((row) => carried?.get(row)?.shape ?? unsignedCanonicalShape(row)),
		...Array.from({ length: count }, () => outboxShape),
	];
	const planShapes = custody.shapes;
	let successorPlanShapes: readonly IssuanceUnsignedCanonicalShape[] =
		ownPlan === undefined && successorPlan !== undefined
			? [...planShapes, successorPlan]
			: rows.plans.map((row) =>
					row === ownPlan && successorPlan !== undefined ? successorPlan : unsignedCanonicalShape(row)
				);
	if (input.sourceCustody !== undefined && fenceCount === 1) {
		const resource = issuanceSourceCustodyPlanResourceForSizing(
			scope,
			ownPlan ?? null,
			custodySourceCount + fenceCount + reserveCount,
			input.sourceCustody,
			handBackOperationBytes
		);
		successorPlanShapes =
			ownPlan === undefined
				? [...planShapes.slice(0, -1), resource]
				: rows.plans.map((row) => (row === ownPlan ? resource : unsignedCanonicalShape(row)));
	}
	const rowsShape = (
		lineages: readonly IssuanceUnsignedCanonicalShape[],
		successor: boolean
	): IssuanceUnsignedCanonicalShape =>
		unsignedRecordShape(
			{},
			{
				lineages: unsignedArrayShape(lineages),
				issued: unsignedArrayShape(
					successor && fenceCount === 1
						? [...issuedShapes, rowShape, ...Array.from({ length: reserveCount }, () => rowShape)]
						: issuedShapes
				),
				outbox: unsignedArrayShape(
					successor && fenceCount === 1
						? [...outboxShapes, outboxShape, ...Array.from({ length: reserveCount }, () => outboxShape)]
						: outboxShapes
				),
				plans: unsignedArrayShape(successor && fenceCount === 1 ? successorPlanShapes : planShapes),
			}
		);
	const canonicalRowsShape = Object.freeze({
		ordinaryPending: rowsShape(pendingLineageShapes, false),
		ordinaryFinal: rowsShape(finalLineageShapes, false),
		successorPending: rowsShape(fenceLineageShapes, true),
		successorFinal: rowsShape(finalLineageShapes, true),
	});
	// Resource-only fields use full safe-integer encodings. The original image
	// constructor's actual counts may describe a different filtered/raw facade;
	// scalar magnitude is not determined by the positive row-size rectangle.
	// This bounds serialization only, without changing a row count or image law.
	const nativeImageByteLength = unsignedRecordWidth(
		{},
		{
			logicalBytes: integerWidth,
			lineageCount: integerWidth,
			issuedCount: integerWidth,
			outboxCount: integerWidth,
			planCount: integerWidth,
			imageDigest: bytesWidth(64),
		}
	);
	const nativeImageShape = unsignedRecordShape(
		{},
		{ logicalBytes: leaf, lineageCount: leaf, issuedCount: leaf, outboxCount: leaf, planCount: leaf, imageDigest: leaf }
	);
	const withImageCapacity = (phase: IssuanceUnsignedPhaseWidths): IssuanceUnsignedPhaseWidths =>
		checkSourceCustodyNativeWidths(
			Object.freeze({
				...phase,
				nativeCensusBytes: unsignedRecordWidth(
					{},
					{ rows: phase.canonicalRowsBytes, image: nativeImageByteLength, control: phase.encodedControlBytes }
				),
			}),
			input.sourceCustody
		);
	// SQLite's committed image contains either the current unsigned intent OR
	// its issued/outbox pair: commitCandidate clears pending and inserts both in
	// one transaction. Older pairs remain complete. This is ONE image's geometry,
	// not credit against independently charged pre/post observations.
	const ordinaryRowOverhead = rowWidth - preimageWidth + bytesWidth(ordinaryPreimage) - ordinaryPreimage;
	const ordinaryIntentOverhead = intentWidth - preimageWidth + bytesWidth(ordinaryPreimage) - ordinaryPreimage;
	const oldIssued = issued.slice(0, rows.issued.length),
		oldOutbox = outbox.slice(0, rows.outbox.length);
	const currentIssued = [
		...oldIssued,
		...Array.from(
			{ length: count },
			(_, index) => ordinaryRowOverhead + payloadPerRow + Number(index < payloadRemainder)
		),
	];
	const currentFinal = withImageCapacity(
		unsignedNativePhaseWidths(
			lineageWidths,
			currentIssued,
			[...oldOutbox, ...Array.from({ length: count }, () => outboxWidth)],
			plans,
			encodedControlBytes
		)
	);
	let pendingNativeCensusByteLength: number | null = null;
	if (count > 0) {
		// RAW PRE is jointly bounded across N slots (N-1 pairs and one intent).
		// Numerical allocation has no identity meaning: every BYTES header keeps
		// its maximum width and only their SUM enters the complete schema codec.
		const intentPayload = payloadPerRow + Number(count - 1 < payloadRemainder);
		const currentPendingLineages = lineageWidths.map((width, index) =>
			index === lineageIndex
				? unsignedRecordWidth(lineageFields, {
						next: integerWidth,
						pendingUnsigned: ordinaryIntentOverhead + intentPayload,
					})
				: width
		);
		pendingNativeCensusByteLength = withImageCapacity(
			unsignedNativePhaseWidths(
				currentPendingLineages,
				currentIssued.slice(0, currentIssued.length - 1),
				[...oldOutbox, ...Array.from({ length: count - 1 }, () => outboxWidth)],
				plans,
				encodedControlBytes
			)
		).nativeCensusBytes;
	}
	const currentAdmission = Object.freeze({
		pendingNativeCensusByteLength,
		finalNativeCensusByteLength: currentFinal.nativeCensusBytes,
		additionalIssuedByteLength: count * ordinaryRowOverhead + aggregatePreimageBytes,
	});
	const planRewriteResource = issuanceRetirementPlanRewriteResourceForSizing(
		rows.plans,
		input.sourceCustody === undefined
			? undefined
			: {
					scope,
					maxSourceCount: custodySourceCount + fenceCount + reserveCount,
					geometry: input.sourceCustody,
					maxHandBackOperationByteLength: handBackOperationBytes,
				}
	);
	// Live nativeIssuance census observed during a same-epoch ordinary finishing
	// suffix (all vertices have planEffect === undefined, so rows.plans is not
	// expanded with post-close sourceCustody plans during the suffix). The
	// terminal vertex's prospective quote still charges full ordinaryPending/
	// ordinaryFinal (with sourceCustody) via nativeUnknown.
	const existingPlanWidths = rows.plans.map((plan) => canonicalWidth(plan, unsignedEncodingLimits));
	const observedNativeCensusBytes = Math.max(
		withImageCapacity(
			unsignedNativePhaseWidths(pendingLineages, issued, outbox, existingPlanWidths, encodedControlBytes)
		).nativeCensusBytes,
		withImageCapacity(unsignedNativePhaseWidths(lineageWidths, issued, outbox, existingPlanWidths, encodedControlBytes))
			.nativeCensusBytes
	);
	return Object.freeze({
		ordinaryPending: withImageCapacity(ordinaryPending),
		ordinaryFinal: withImageCapacity(ordinaryFinal),
		successorPending: withImageCapacity(successorPending),
		successorFinal: withImageCapacity(successorFinal),
		observedNativeCensusBytes,
		currentAdmission,
		canonicalRowsShape,
		nativeImageByteLength,
		nativeImageShape,
		...(planRewriteResource === undefined ? {} : { planRewriteResource }),
	});
}

/** Candidate-free numerical projection of the ORIGINAL sources=[] successor
 * merge: absent prior plan starts with empty entries; existing entries survive
 * byte-for-byte. This emits no plan, pending intent, native row or capability.
 * The caller independently establishes terminality, frontier and preview
 * currency through the actual room/native owner. The full unsigned successor
 * constructor deliberately remains an independent oracle.
 */
export function issuanceOrdinarySuccessorPlanResourceForSizing(
	scope: DurableIssueScope,
	prior: SettlementPlan | null
): Readonly<{ byteLength: number; items: number; maxDepth: number }> {
	assertDurableIssueScope(scope);
	const captured = prior === null ? null : copySettlementPlan(prior, scope);
	if (
		captured === undefined ||
		(captured !== null && captured.revision > Number.MAX_SAFE_INTEGER - (captured.fenceSequence === null ? 1 : 2))
	)
		throw invalid();
	// These are the same original plan fields, with only the two finite scalar
	// slots widened. An empty array is schema geometry, never an installed plan.
	const fields =
		captured === null
			? { scope: copyDurableIssueScope(scope), entries: [] }
			: (({
					revision: _revision,
					fenceSequence: _fence,
					...rest
				}): Omit<SettlementPlan, "revision" | "fenceSequence"> => rest)(captured);
	const integerWidth = canonicalWidth(Number.MAX_SAFE_INTEGER);
	const shape = unsignedRecordShape(fields, {
		revision: { items: 1, maxDepth: 0 },
		fenceSequence: { items: 1, maxDepth: 0 },
	});
	return Object.freeze({
		byteLength: unsignedRecordWidth(fields, { revision: integerWidth, fenceSequence: integerWidth }),
		items: shape.items,
		maxDepth: shape.maxDepth,
	});
}

/** Numerical capacity of any entry-removal rewrite of these original plans, in rule A's digest
 * form (plan-rewrite-2): one {author, beforeDigest, afterDigest} record per plan that can change.
 * The BEFORE images live in the store's side row, outside the census; the custody plan geometry is
 * still checked against the native read bound here, since the side row holds that plan. No target
 * plan, authority, digest or receipt is fabricated by this projection. */
export function issuanceRetirementPlanRewriteResourceForSizing(
	plans: readonly SettlementPlan[],
	sourceCustody?: Readonly<{
		scope: DurableIssueScope;
		maxSourceCount: number;
		geometry: IssuanceSourceCustodyGeometry;
		maxHandBackOperationByteLength?: number;
	}>
): Readonly<{ byteLength: number; items: number; maxDepth: number }> | undefined {
	const own =
		sourceCustody === undefined
			? undefined
			: plans.find(
					(plan) =>
						plan.scope.objectId === sourceCustody.scope.objectId && plan.scope.author === sourceCustody.scope.author
				);
	const authors = plans
		.filter((plan) => plan !== own && plan.entries.length !== 0)
		.map((plan) => {
			if (copySettlementPlan(plan, plan.scope) === undefined) throw invalid();
			return plan.scope.author;
		});
	if (sourceCustody !== undefined) {
		issuanceSourceCustodyPlanResourceForSizing(
			sourceCustody.scope,
			own ?? null,
			sourceCustody.maxSourceCount,
			sourceCustody.geometry,
			sourceCustody.maxHandBackOperationByteLength
		);
		authors.push(sourceCustody.scope.author);
	}
	if (authors.length === 0) return undefined;
	const known = {
		kind: "v3-issuance-retirement-plan-rewrite-2",
		sourceImageDigest: "0".repeat(64),
		targetImageDigest: "0".repeat(64),
	};
	const digestFields = { beforeDigest: "0".repeat(64), afterDigest: "0".repeat(64) };
	const shape = unsignedRecordShape(known, {
		plans: unsignedArrayShape(authors.map((author) => unsignedRecordShape({ author, ...digestFields }, {}))),
	});
	const width = unsignedRecordWidth(known, {
		plans: unsignedArrayWidth(authors.map((author) => unsignedRecordWidth({ author, ...digestFields }, {}))),
	});
	return Object.freeze({ byteLength: width, ...shape });
}

export interface IssuanceUnsignedSuccessorFencePhaseWidths extends IssuanceUnsignedPhaseWidths {
	readonly controlRevisionDelta: number;
	readonly nativeImageBytes: number;
}

/** Original finite fence mutation counts, shared by full native widths and
 * resource-only arithmetic. No row/image, admission or paid credit is minted. */
export function issuanceUnsignedSuccessorFenceRevisionDeltas(
	input: Readonly<{
		hasImmediateIntent: boolean;
		inheritedPhase: "reserved" | "entered" | undefined;
		pendingAcknowledgementCount: number;
		planChanged: boolean;
		continuationControlRevisionDelta?: number;
	}>
): Readonly<{
	immediate: number;
	beforeFence: number;
	reserved: number;
	entered: number;
	final: number;
	published: number;
}> {
	if (
		typeof input.hasImmediateIntent !== "boolean" ||
		typeof input.planChanged !== "boolean" ||
		(input.inheritedPhase !== undefined && input.inheritedPhase !== "reserved" && input.inheritedPhase !== "entered") ||
		!Number.isSafeInteger(input.pendingAcknowledgementCount) ||
		input.pendingAcknowledgementCount < 0 ||
		(input.continuationControlRevisionDelta !== undefined &&
			(!Number.isSafeInteger(input.continuationControlRevisionDelta) || input.continuationControlRevisionDelta < 0))
	)
		throw invalid();
	const immediate = !input.hasImmediateIntent
		? 0
		: Number(input.inheritedPhase === undefined) + Number(input.inheritedPhase !== "entered") + 1;
	const beforeFence =
		(input.continuationControlRevisionDelta ?? input.pendingAcknowledgementCount + Number(input.hasImmediateIntent)) +
		Number(input.planChanged);
	if (!Number.isSafeInteger(immediate + beforeFence + 4)) throw invalid();
	return Object.freeze({
		immediate,
		beforeFence,
		reserved: beforeFence + 1,
		entered: beforeFence + 2,
		final: beforeFence + 3,
		published: beforeFence + 4,
	});
}

/** Original pure room preparation for one remaining settlement job. */
export interface IssuanceUnsignedContinuationJob {
	readonly intent: IssuanceUnsignedProspectiveIntent;
	/** The original split owner writes this progress descriptor before its first chunk. */
	readonly initializeProgress?: Readonly<{ sourceSequence: number; intentCount: number; intentDigest: Uint8Array }>;
}

/**
 * Complete native widths for a finite unsigned settlement continuation. Only
 * a supplied first job is a real pending native intent. An absent first job
 * starts from the exact existing local lineage without received-work issuance
 * or ACK effects; actual subsequent local jobs still reserve publication and
 * their complete native phases. Later exact PREs remain pure
 * preparation: their signatures are missing, and charged as UNKNOWN BYTES64
 * in every native phase. These rows must never be used as authentication input.
 */
export function issuanceUnsignedContinuationWidths(
	rows: IssuanceRetirementRows,
	scope: DurableIssueScope,
	first: IssuanceUnsignedProspectiveIntent | undefined,
	control: DurableIssuanceRetirementControl | null,
	continuation: readonly IssuanceUnsignedContinuationJob[]
): Readonly<{
	finalRows: UnsignedFinalRows;
	phases: readonly Readonly<{
		authorSequence: number;
		phase: "reserved" | "entered" | "final";
		widths: IssuanceUnsignedSuccessorFencePhaseWidths;
	}>[];
	final: IssuanceUnsignedSuccessorFencePhaseWidths;
}> {
	if (first !== undefined) issuanceUnsignedPostimageWidths(rows, scope, first, control);
	else {
		assertDurableIssueScope(scope);
		issuanceRetirementImageBound(rows, scope.objectId);
		const lineage = rows.lineages.find((row) => row.author === scope.author);
		if (lineage === undefined || lineage.exhausted || lineage.pendingUnsigned !== undefined) throw invalid();
		if (control !== null && captureIssuanceRetirementControl(control).objectId !== scope.objectId) throw invalid();
	}
	const initial = rows.lineages.some((row) => row.author === scope.author)
		? rows
		: {
				...rows,
				lineages: [...rows.lineages, { ...scope, next: 0, exhausted: false, prunedThroughAuthorSequence: null }],
			};
	const normalize = (value: UnsignedFinalRows): UnsignedFinalRows => ({
		lineages: [...value.lineages].sort((a, b) =>
			compareDurableIssuanceCompoundKeys([a.objectId, a.author, 0], [b.objectId, b.author, 0])
		),
		issued: [...value.issued].sort((a, b) =>
			compareDurableIssuanceCompoundKeys(
				[a.objectId, a.author, a.authorSequence],
				[b.objectId, b.author, b.authorSequence]
			)
		),
		outbox: [...value.outbox].sort((a, b) =>
			compareDurableIssuanceCompoundKeys(
				[a.objectId, a.author, a.authorSequence],
				[b.objectId, b.author, b.authorSequence]
			)
		),
		plans: [...value.plans].sort((a, b) =>
			compareDurableIssuanceCompoundKeys([a.scope.objectId, a.scope.author, 0], [b.scope.objectId, b.scope.author, 0])
		),
	});
	let projected = normalize(first === undefined ? initial : unsignedFinalRows(initial, scope, first));
	const inherited = rows.lineages.find((row) => row.author === scope.author)?.pendingUnsigned;
	const immediateDelta =
		first === undefined ? 0 : (inherited === undefined ? 1 : 0) + (inherited?.phase === "entered" ? 0 : 1) + 1;
	const unknown64 = 1 + unsignedVaruintWidth(64) + 64;
	const image = (
		widths: IssuanceUnsignedPhaseWidths,
		delta: number,
		selected: UnsignedFinalRows
	): IssuanceUnsignedSuccessorFencePhaseWidths =>
		Object.freeze({
			...widths,
			controlRevisionDelta: delta,
			nativeImageBytes: unsignedNativeImageWidth(
				widths.canonicalRowsBytes,
				selected.lineages.length,
				selected.issued.length,
				selected.outbox.length,
				selected.plans.length
			),
		});
	const phases: {
		authorSequence: number;
		phase: "reserved" | "entered" | "final";
		widths: IssuanceUnsignedSuccessorFencePhaseWidths;
	}[] = [];
	const unknownSequences = new Set(first === undefined ? [] : [first.authorSequence]);
	const publicationRequired = first !== undefined || continuation.length !== 0;
	let delta = publicationRequired
		? projected.outbox.filter((row) => row.author === scope.author && row.publishState === "pending").length
		: 0;
	if (publicationRequired)
		projected = {
			...projected,
			outbox: projected.outbox.map((row) =>
				row.author === scope.author ? { ...row, publishState: "published" as const } : row
			),
		};
	const size = (
		selected: UnsignedFinalRows,
		pending: IssuanceUnsignedProspectiveIntent | undefined,
		phase: "reserved" | "entered" | "final",
		revisionDelta: number
	): IssuanceUnsignedSuccessorFencePhaseWidths => {
		const incarnation = control === null ? unknown64 : canonicalWidth(control.incarnation);
		const pendingWidth =
			pending === undefined ? undefined : unsignedRecordWidth({ ...pending, phase }, { incarnation });
		const lineages = selected.lineages.map((row) =>
			row.author === scope.author && pendingWidth !== undefined
				? unsignedRecordWidth(row, { pendingUnsigned: pendingWidth })
				: canonicalWidth(row, unsignedEncodingLimits)
		);
		const issued = selected.issued.map((row) =>
			unknownSequences.has(row.authorSequence) && row.author === scope.author
				? unsignedRecordWidth(row, { signature: unknown64 })
				: canonicalWidth(row, unsignedEncodingLimits)
		);
		const widths = unsignedNativePhaseWidths(
			lineages,
			issued,
			selected.outbox.map((row) => canonicalWidth(row, unsignedEncodingLimits)),
			selected.plans.map((row) => canonicalWidth(row, unsignedEncodingLimits)),
			control === null && immediateDelta + revisionDelta === 0
				? canonicalWidth(null)
				: unsignedNativeControlWidth(control, scope.objectId, immediateDelta + revisionDelta)
		);
		return image(widths, revisionDelta, selected);
	};
	for (const job of continuation) {
		if (phases.length >= ISSUANCE_RETIREMENT_LIMITS.maxRows * 3) throw invalid();
		if (job.initializeProgress !== undefined) {
			const progress = job.initializeProgress;
			const prior = projected.plans.find((row) => row.scope.author === scope.author);
			const entry = prior?.entries.find((row) => settlementEntryNamesOwnRow(row, progress.sourceSequence));
			if (
				prior === undefined ||
				entry === undefined ||
				entry.replacementSequence !== null ||
				entry.replacementProgress !== undefined ||
				entry.disposition === "expire" ||
				entry.disposition === "committed" ||
				entry.disposition === "manual-review" ||
				entry.disposition === "inherited" ||
				!Number.isSafeInteger(progress.intentCount) ||
				progress.intentCount < 1 ||
				!(progress.intentDigest instanceof Uint8Array) ||
				progress.intentDigest.byteLength !== 32
			)
				throw invalid();
			const next = copySettlementPlan(
				{
					...prior,
					revision: prior.revision + 1,
					entries: prior.entries.map((row) =>
						row === entry
							? {
									...row,
									replacementProgress: {
										version: 1,
										intentCount: progress.intentCount,
										intentDigest: progress.intentDigest,
										chunks: [],
									},
								}
							: row
					),
				},
				scope
			);
			if (next === undefined) throw invalid();
			projected = { ...projected, plans: projected.plans.map((row) => (row === prior ? next : row)) };
			delta += 1;
		}
		const intent = job.intent;
		const captured = captureIssuanceNativeSignInput({
			scope,
			exactCanonicalUnsignedVertexBytes: intent.canonicalPreimageBytes,
		});
		if (
			captured.sequence !== intent.authorSequence ||
			!issuanceRetirementBytesEqual(captured.digest, intent.digest) ||
			intent.kind !== "v3-issuance-pending-unsigned-1" ||
			intent.planEffect?.kind !== "replacement"
		)
			throw invalid();
		for (const phase of ["reserved", "entered"] as const)
			phases.push({
				authorSequence: captured.sequence,
				phase,
				widths: size(projected, intent, phase, delta + (phase === "reserved" ? 1 : 2)),
			});
		projected = normalize(unsignedFinalRows(projected, scope, intent));
		unknownSequences.add(captured.sequence);
		delta += 3;
		phases.push({
			authorSequence: captured.sequence,
			phase: "final",
			widths: size(projected, undefined, "final", delta),
		});
		projected = {
			...projected,
			outbox: projected.outbox.map((row) =>
				row.author === scope.author && row.authorSequence === captured.sequence
					? { ...row, publishState: "published" as const }
					: row
			),
		};
		delta += 1;
	}
	return Object.freeze({
		finalRows: projected,
		phases: Object.freeze(phases.map((row) => Object.freeze(row))),
		final: size(projected, undefined, "final", delta),
	});
}

/**
 * Projects the ordinary successor fence after one original unsigned job, its
 * publication ACKs and the original room's merged plan. Every unknown future
 * preimage, digest, incarnation and signature contributes an encoded length,
 * never placeholder native bytes or signing/settlement authority.
 * @param rows - Complete actual native source rows before the immediate job.
 * @param scope - Original addressed lineage.
 * @param input - Genuine immediate unsigned intent, or undefined for an unchanged
 * actual local basis when the separate admitted candidate is received work.
 * @param control - Actual source control, or actual absence before original birth.
 * @param successor - Original merged successor plan and the complete future preimage length.
 * @returns Complete correlated fence job phases, before the fence's publication ACK.
 */
export function issuanceUnsignedSuccessorFenceWidths(
	rows: IssuanceRetirementRows,
	scope: DurableIssueScope,
	input: IssuanceUnsignedProspectiveIntent | undefined,
	control: DurableIssuanceRetirementControl | null,
	successor: Readonly<{
		plan: SettlementPlan;
		canonicalPreimageByteLength: number;
		continuation?: readonly IssuanceUnsignedContinuationJob[];
	}>,
	sourceCustody?: IssuanceSourceCustodyGeometry
): Readonly<Record<"reserved" | "entered" | "final", IssuanceUnsignedSuccessorFencePhaseWidths>> {
	// This call preserves all existing exact source, pending identity, unsigned,
	// plan-effect and codec-limit guards before constructing width-only leaves.
	if (input !== undefined) issuanceUnsignedPostimageWidths(rows, scope, input, control);
	else issuanceUnsignedContinuationWidths(rows, scope, undefined, control, []);
	const captured =
		input === undefined
			? undefined
			: captureIssuanceNativeSignInput({
					scope,
					exactCanonicalUnsignedVertexBytes: input.canonicalPreimageBytes,
				});
	const originalLineage = rows.lineages.find((row) => row.author === scope.author);
	const originalNext = originalLineage?.sequenceBlockIssuedThrough ?? originalLineage?.next;
	const beforeSequence = captured?.sequence ?? (typeof originalNext === "number" ? originalNext - 1 : NaN);
	const plan = copySettlementPlan(successor.plan, scope);
	if (
		plan === undefined ||
		plan.fenceSequence !== null ||
		!Number.isSafeInteger(successor.canonicalPreimageByteLength) ||
		successor.canonicalPreimageByteLength <= 0 ||
		successor.canonicalPreimageByteLength > ISSUANCE_RETIREMENT_LIMITS.maxBytes ||
		!Number.isSafeInteger(beforeSequence + 1)
	)
		throw invalid();
	const existing = rows.lineages.find((l) => l.author === scope.author);
	const initialRows =
		existing === undefined
			? {
					...rows,
					lineages: [...rows.lineages, { ...scope, next: 0, exhausted: false, prunedThroughAuthorSequence: null }],
				}
			: rows;
	const continuation =
		successor.continuation === undefined
			? undefined
			: issuanceUnsignedContinuationWidths(rows, scope, input, control, successor.continuation);
	const immediate =
		continuation?.finalRows ?? (input === undefined ? initialRows : unsignedFinalRows(initialRows, scope, input));
	const sequence = (successor.continuation?.at(-1)?.intent.authorSequence ?? beforeSequence) + 1;
	const selectedLineage = immediate.lineages.find((l) => l.author === scope.author);
	const selectedNext = selectedLineage?.sequenceBlockIssuedThrough ?? selectedLineage?.next;
	if (selectedLineage === undefined || selectedLineage.exhausted || selectedNext !== sequence) throw invalid();
	const previousPlan = immediate.plans.find((p) => p.scope.author === scope.author);
	const planChanged = previousPlan === undefined || !canonicalValuesEqual(previousPlan, plan);
	const plans =
		previousPlan === undefined
			? [...immediate.plans, plan]
			: immediate.plans.map((p) => (p === previousPlan ? plan : p));
	const finalPlan = applySettlementPlanEffect(plan, { kind: "fence" }, sequence);
	const inherited = existing?.pendingUnsigned;
	const revisionDeltas = issuanceUnsignedSuccessorFenceRevisionDeltas({
		hasImmediateIntent: input !== undefined,
		inheritedPhase: inherited?.phase,
		planChanged,
		pendingAcknowledgementCount:
			continuation === undefined
				? rows.outbox.filter(
						(r) => r.objectId === scope.objectId && r.author === scope.author && r.publishState === "pending"
					).length
				: 0,
		...(continuation === undefined
			? {}
			: { continuationControlRevisionDelta: continuation.final.controlRevisionDelta }),
	});
	const immediateDelta = revisionDeltas.immediate;
	const bytesWidth = (length: number): number => 1 + unsignedVaruintWidth(length) + length;
	const unknown64 = bytesWidth(64),
		unknown32 = bytesWidth(32);
	const originalControl = control === null ? null : captureIssuanceRetirementControl(control);
	const incarnationWidth = originalControl === null ? unknown64 : canonicalWidth(originalControl.incarnation);
	const unknownPreimage = bytesWidth(successor.canonicalPreimageByteLength);
	type RowWidth = Readonly<{ key: readonly [string, string, number]; width: number }>;
	const orderedWidths = (widths: readonly RowWidth[]): number[] =>
		[...widths].sort((left, right) => compareDurableIssuanceCompoundKeys(left.key, right.key)).map((row) => row.width);
	const issuedBefore: RowWidth[] = immediate.issued.map((row) => ({
		key: [row.objectId, row.author, row.authorSequence],
		width: !("signature" in row)
			? unsignedRecordWidth(row, { signature: unknown64 })
			: canonicalWidth(row, unsignedEncodingLimits),
	}));
	const outboxBefore: RowWidth[] = immediate.outbox.map((row) => ({
		key: [row.objectId, row.author, row.authorSequence],
		width: canonicalWidth(
			row.objectId === scope.objectId && row.author === scope.author ? { ...row, publishState: "published" } : row,
			unsignedEncodingLimits
		),
	}));
	const make = (phase: "reserved" | "entered" | "final"): IssuanceUnsignedSuccessorFencePhaseWidths => {
		const intentWidth = unsignedRecordWidth(
			{
				kind: "v3-issuance-pending-unsigned-1",
				authorSequence: sequence,
				phase: phase === "reserved" ? "reserved" : "entered",
				planEffect: { kind: "fence" },
				exactCanonicalPlanBytes: encodeCanonical(plan),
			},
			{ incarnation: incarnationWidth, canonicalPreimageBytes: unknownPreimage, digest: unknown32 }
		);
		const lineages = [...immediate.lineages]
			.sort((left, right) =>
				compareDurableIssuanceCompoundKeys([left.objectId, left.author, 0], [right.objectId, right.author, 0])
			)
			.map((l) =>
				l === selectedLineage
					? phase === "final"
						? canonicalWidth(
								{
									...l,
									next: sequence === Number.MAX_SAFE_INTEGER ? sequence : sequence + 1,
									exhausted: sequence === Number.MAX_SAFE_INTEGER,
								},
								unsignedEncodingLimits
							)
						: unsignedRecordWidth(l, { pendingUnsigned: intentWidth })
					: canonicalWidth(l, unsignedEncodingLimits)
			);
		const issued = orderedWidths(
			phase === "final"
				? [
						...issuedBefore,
						{
							key: [scope.objectId, scope.author, sequence],
							width: unsignedRecordWidth(
								{ ...scope, authorSequence: sequence },
								{ canonicalPreimageBytes: unknownPreimage, digest: unknown32, signature: unknown64 }
							),
						},
					]
				: issuedBefore
		);
		const outbox = orderedWidths(
			phase === "final"
				? [
						...outboxBefore,
						{
							key: [scope.objectId, scope.author, sequence],
							width: unsignedRecordWidth(
								{ ...scope, authorSequence: sequence, publishState: "pending" },
								{ digest: unknown32 }
							),
						},
					]
				: outboxBefore
		);
		const phasePlans = [...plans]
			.sort((left, right) =>
				compareDurableIssuanceCompoundKeys(
					[left.scope.objectId, left.scope.author, 0],
					[right.scope.objectId, right.scope.author, 0]
				)
			)
			.map((p) => (phase === "final" && p === plan ? finalPlan : p));
		const immediateSources = issuancePotentialSourceCustody(
			{ issued: immediate.issued, plans: phasePlans },
			scope,
			sourceCustody
		);
		const planWidths = sourceCustodyPlanWidths(
			phasePlans,
			scope,
			{
				count: immediateSources.count + 1,
				maxPreimageByteLength: Math.max(immediateSources.maxPreimageByteLength, successor.canonicalPreimageByteLength),
			},
			sourceCustody,
			immediate.issued.reduce((sum, row) => sum + row.canonicalPreimageBytes.byteLength + 96, 0) +
				successor.canonicalPreimageByteLength +
				96 +
				(phase === "final" ? 0 : intentWidth)
		).widths;
		const controlRevisionDelta = revisionDeltas[phase];
		const widths = unsignedNativePhaseWidths(
			lineages,
			issued,
			outbox,
			planWidths,
			unsignedNativeControlWidth(originalControl, scope.objectId, immediateDelta + controlRevisionDelta)
		);
		checkSourceCustodyNativeWidths(widths, sourceCustody);
		return Object.freeze({
			...widths,
			controlRevisionDelta,
			nativeImageBytes: unsignedNativeImageWidth(
				widths.canonicalRowsBytes,
				lineages.length,
				issued.length,
				outbox.length,
				planWidths.length
			),
		});
	};
	return Object.freeze({ reserved: make("reserved"), entered: make("entered"), final: make("final") });
}
export interface DurableIssuanceRetirementControlRead {
	readonly control: DurableIssuanceRetirementControl;
	readonly image: DurableIssuanceRetirementImage;
	readonly domainDigest: string;
	prepareFence(input: DurableIssuanceRetirementPreparation): Promise<DurableIssuanceRetirementControl>;
	abortPrepared(): Promise<DurableIssuanceRetirementControl>;
	commitPrepared(): Promise<DurableIssuanceRetirementControl>;
	release(): Promise<void>;
}

/**
 * Copies the original native job context; the currency fields grant no eligibility.
 * @param input - Original caller context captured before entering native work.
 * @returns Detached mechanical currency and settlement context, if supplied.
 */
export function captureIssuanceNativeSignContext(input: unknown): DurableIssueSignContext | undefined {
	if (input === undefined) return undefined;
	if (typeof input !== "object" || input === null) throw invalid();
	const keys = Reflect.ownKeys(input);
	const allowed = [
		"planEffect",
		"expectedIssuanceImageDigest",
		"expectedIssuanceControlBytes",
		"settlementReplacementReserve",
	];
	if (
		keys.some((k) => typeof k !== "string" || !allowed.includes(k)) ||
		!isClosedDurableIssuanceRecord(input, keys as string[])
	)
		throw invalid();
	const effect = input.planEffect === undefined ? undefined : copySettlementPlanEffect(input.planEffect);
	if (input.planEffect !== undefined && effect === undefined) throw invalid();
	const reserve = Object.hasOwn(input, "settlementReplacementReserve")
		? captureSettlementReplacementReserve(input.settlementReplacementReserve)
		: undefined;
	if (reserve !== undefined && effect !== undefined && effect.kind !== "hand-back") throw invalid();
	const reserved = reserve === undefined ? {} : { settlementReplacementReserve: reserve };
	const hasImage = Object.hasOwn(input, "expectedIssuanceImageDigest");
	const hasControl = Object.hasOwn(input, "expectedIssuanceControlBytes");
	if (hasImage !== hasControl) throw invalid();
	if (!hasImage) return Object.freeze(effect === undefined ? reserved : { planEffect: effect, ...reserved });
	const expectedIssuanceImageDigest = digest(input.expectedIssuanceImageDigest);
	const rawControlBytes = input.expectedIssuanceControlBytes;
	let controlView: Uint8Array | null = null;
	if (rawControlBytes !== null) {
		if (!(rawControlBytes instanceof Uint8Array)) throw invalid();
		const typedArrayPrototype = Object.getPrototypeOf(Uint8Array.prototype);
		const length = (
			Object.getOwnPropertyDescriptor(typedArrayPrototype, "byteLength") as { get(this: Uint8Array): number }
		).get.call(rawControlBytes);
		const buffer = (
			Object.getOwnPropertyDescriptor(typedArrayPrototype, "buffer") as { get(this: Uint8Array): ArrayBuffer }
		).get.call(rawControlBytes);
		const offset = (
			Object.getOwnPropertyDescriptor(typedArrayPrototype, "byteOffset") as { get(this: Uint8Array): number }
		).get.call(rawControlBytes);
		if (
			length === 0 ||
			length > ISSUANCE_RETIREMENT_LIMITS.maxBytes ||
			(typeof SharedArrayBuffer !== "undefined" && buffer instanceof SharedArrayBuffer)
		)
			throw invalid();
		// A fixed plain view prevents caller-owned getters from running between
		// the intrinsic bound and the original detaching copy owner.
		controlView = new Uint8Array(buffer, offset, length);
	}
	const bytes = controlView === null ? null : copyDurableIssuanceBytes(controlView);
	if (bytes === undefined || (bytes !== null && bytes.byteLength > ISSUANCE_RETIREMENT_LIMITS.maxBytes))
		throw invalid();
	if (bytes !== null) {
		const control = decodeIssuanceRetirementControl(bytes);
		if (!issuanceRetirementBytesEqual(bytes, encodeIssuanceRetirementControl(control))) throw invalid();
	}
	return Object.freeze({
		...(effect === undefined ? {} : { planEffect: effect }),
		...reserved,
		expectedIssuanceImageDigest,
		expectedIssuanceControlBytes: bytes,
	});
}

function captureSettlementReplacementReserve(input: unknown): Readonly<{ maxDependencies: number }> {
	if (!isClosedDurableIssuanceRecord(input, ["maxDependencies"])) throw invalid();
	const maxDependencies = input.maxDependencies;
	if (
		typeof maxDependencies !== "number" ||
		!Number.isSafeInteger(maxDependencies) ||
		maxDependencies < 1 ||
		maxDependencies > 1024
	)
		throw invalid();
	return Object.freeze({ maxDependencies });
}

/** Captures the original serializer's exact unsigned bytes; not source/ACL authority. */
export function captureIssuanceNativeSignInput(input: unknown): Readonly<{
	scope: DurableIssueScope;
	bytes: Uint8Array;
	sequence: number;
	digest: Uint8Array;
}> {
	if (!isClosedDurableIssuanceRecord(input, ["scope", "exactCanonicalUnsignedVertexBytes"])) throw invalid();
	assertDurableIssueScope(input.scope);
	const scope = copyDurableIssueScope(input.scope);
	const raw = input.exactCanonicalUnsignedVertexBytes;
	if (!(raw instanceof Uint8Array) || raw.byteLength === 0 || raw.byteLength > ISSUANCE_RETIREMENT_LIMITS.maxBytes)
		throw invalid();
	const bytes = new Uint8Array(raw);
	const signInputLimits = {
		maxBytes: ISSUANCE_RETIREMENT_LIMITS.maxBytes,
		maxDepth: 32,
		maxItems: ISSUANCE_RETIREMENT_LIMITS.maxRows * 128,
	};
	const decoded = decodeCanonicalExactness(bytes, {
		maxBytes: signInputLimits.maxBytes,
		maxDepth: signInputLimits.maxDepth,
	});
	const value = decoded.value;
	if (
		!(decoded.exact && bytes.byteLength <= signInputLimits.maxItems) &&
		!issuanceRetirementBytesEqual(encodeCanonical(value, signInputLimits), bytes)
	)
		throw invalid();
	if (value === null || typeof value !== "object" || !("authorSequence" in value)) throw invalid();
	const sequence = Reflect.get(value, "authorSequence") as unknown;
	if (!isValidDurableAuthorSequence(sequence) || !decodeDurableIssuancePreimage(bytes, scope, sequence))
		throw invalid();
	return Object.freeze({ scope, bytes, sequence, digest: hashDomain("ts-drp/vertex/v3", bytes) });
}

/** Joins original native exclusion after the callback and preserves all failures. */
export async function joinIssuanceNativeSign<T>(
	check: () => Promise<void>,
	release: () => Promise<void>,
	sign: () => Promise<T>
): Promise<T> {
	let value: T | undefined,
		failed = false,
		primary: unknown;
	try {
		await check();
		value = await sign();
		await check();
	} catch (error) {
		failed = true;
		primary = error;
	}
	try {
		await release();
	} catch (error) {
		if (failed)
			throw new AggregateError([primary, error], "issuance native sign and release failed", { cause: primary });
		throw error;
	}
	if (failed) throw primary;
	return value as T;
}
const invalid = (): Error => new DurableIssuanceInvalidArgumentError("invalid issuance retirement input");
/**
 * Creates non-authoritative retry evidence for a refused native transition.
 * @param message - Non-authoritative diagnostic text.
 * @returns A typed non-poisoning refusal.
 */
export const issuanceRetirementRefusal = (message: string): Error =>
	createDurableIssuanceFailure("ISSUANCE_RETRY_REQUIRED", message);
const hex = /^[0-9a-f]{64}$/u;
/**
 *
 * @param bytes - Original owned digest bytes.
 * @returns The detached owner result or a typed refusal.
 */
export function issuanceRetirementHex(bytes: Uint8Array): string {
	return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
}
function integer(v: unknown): number {
	if (typeof v !== "number" || !Number.isSafeInteger(v) || v < 0) throw invalid();
	return v;
}
function digest(v: unknown): string {
	if (typeof v !== "string" || !hex.test(v)) throw invalid();
	return v;
}
/**
 *
 * @param input - Untrusted closed input.
 * @returns The detached owner result or a typed refusal.
 */
export function captureIssuanceRetirementObject(input: unknown): string {
	if (!isClosedDurableIssuanceRecord(input, ["objectId"]) || !isValidDurableScopeField(input.objectId)) throw invalid();
	return input.objectId;
}
function key(h: DurableIssuanceRetirementHole): string {
	return JSON.stringify([h.author, h.authorSequence, h.digest]);
}

function retirementPlanBytes(plan: SettlementPlan): Uint8Array {
	return encodeCanonical(plan, {
		maxBytes: ISSUANCE_RETIREMENT_LIMITS.maxBytes,
		maxDepth: 12,
		maxItems: ISSUANCE_RETIREMENT_LIMITS.maxRows * 32,
	});
}

// Verify-once memos keyed by exact canonical bytes (see verified-once.ts). Bounded
// so that a full-size (1 MiB) record still fits; entries never escape.
const VERIFIED_ONCE_LIMITS = Object.freeze({ maxEntries: 32, maxBytes: 8 * ISSUANCE_RETIREMENT_LIMITS.maxBytes });
const verifiedPlans = new IssuanceVerifiedOnceBytes<SettlementPlan>(VERIFIED_ONCE_LIMITS);
const verifiedControls = new IssuanceVerifiedOnceBytes<DurableIssuanceRetirementControl>(VERIFIED_ONCE_LIMITS);
let countsBase = { control: { verifications: 0, hits: 0 }, plan: { verifications: 0, hits: 0 } };
/**
 * Diagnostic work counts for the retirement control and embedded plan verifications.
 * @returns Full verifications and memo hits since the last reset.
 */
export function issuanceRetirementVerificationCounts(): Readonly<{
	control: IssuanceVerifiedOnceCounts;
	plan: IssuanceVerifiedOnceCounts;
}> {
	const control = verifiedControls.counts(),
		plan = verifiedPlans.counts();
	return {
		control: {
			verifications: control.verifications - countsBase.control.verifications,
			hits: control.hits - countsBase.control.hits,
		},
		plan: { verifications: plan.verifications - countsBase.plan.verifications, hits: plan.hits - countsBase.plan.hits },
	};
}
/** Resets the diagnostic work counts and keeps every verified result. */
export function resetIssuanceRetirementVerificationCounts(): void {
	countsBase = { control: verifiedControls.counts(), plan: verifiedPlans.counts() };
}
/** Drops every verified result and resets the diagnostic work counts. Never needed for soundness. */
export function clearIssuanceRetirementVerifiedOnce(): void {
	verifiedControls.clear();
	verifiedPlans.clear();
	resetIssuanceRetirementVerificationCounts();
}

/**
 * Verifies exact canonical settlement-plan bytes at most once per byte image.
 * @param input - Untrusted plan bytes.
 * @returns `plan`, the SHARED verified plan (read it, never let it escape or mutate it),
 * and `bytes`, this call's own copy of the input, which equals `retirementPlanBytes(plan)`.
 */
function verifiedRetirementPlan(input: unknown): Readonly<{ plan: SettlementPlan; bytes: Uint8Array }> {
	const bytes = copyDurableIssuanceBytes(input);
	if (bytes === undefined || bytes.byteLength > ISSUANCE_RETIREMENT_LIMITS.maxBytes) throw invalid();
	const plan = verifiedPlans.verify(bytes, () => {
		const value = decodeCanonical(bytes);
		const hasContexts = typeof value === "object" && value !== null && Object.hasOwn(value, "sourceContexts");
		const hasHandBacks = typeof value === "object" && value !== null && Object.hasOwn(value, "handBacks");
		const hasMemberFrontier = typeof value === "object" && value !== null && Object.hasOwn(value, "memberFrontier");
		const hasCompletedSourceCustody =
			typeof value === "object" && value !== null && Object.hasOwn(value, "completedSourceCustody");
		const hasReissueOrigins = typeof value === "object" && value !== null && Object.hasOwn(value, "reissueOrigins");
		const hasSourceAuthorities =
			typeof value === "object" && value !== null && Object.hasOwn(value, "sourceAuthorities");
		if (
			!isClosedDurableIssuanceRecord(value, [
				"scope",
				"revision",
				"fenceSequence",
				"entries",
				...(hasContexts ? ["sourceContexts"] : []),
				...(hasHandBacks ? ["handBacks"] : []),
				...(hasMemberFrontier ? ["memberFrontier"] : []),
				...(hasCompletedSourceCustody ? ["completedSourceCustody"] : []),
				...(hasReissueOrigins ? ["reissueOrigins"] : []),
				...(hasSourceAuthorities ? ["sourceAuthorities"] : []),
			])
		)
			throw invalid();
		assertDurableIssueScope(value.scope);
		const verified = copySettlementPlan(value, value.scope);
		if (verified === undefined || !issuanceRetirementBytesEqual(bytes, retirementPlanBytes(verified))) throw invalid();
		return verified;
	});
	return { plan, bytes };
}

function retirementPlanFromBytes(input: unknown): SettlementPlan {
	return detachIssuanceVerifiedValue(verifiedRetirementPlan(input).plan);
}

function captureIssuanceRetirementPlanRewrite(input: unknown): DurableIssuanceRetirementPlanRewrite {
	if (
		isClosedDurableIssuanceRecord(input, ["kind", "sourceImageDigest", "targetImageDigest", "plans"]) &&
		input.kind === "v3-issuance-retirement-plan-rewrite-2"
	)
		return captureIssuanceRetirementPlanRewriteDigests(input);
	if (
		!isClosedDurableIssuanceRecord(input, ["kind", "sourceImageDigest", "targetImageDigest", "plans"]) ||
		input.kind !== "v3-issuance-retirement-plan-rewrite-1" ||
		!Array.isArray(input.plans) ||
		Object.getPrototypeOf(input.plans) !== Array.prototype ||
		input.plans.length === 0 ||
		input.plans.length > ISSUANCE_RETIREMENT_LIMITS.maxRows ||
		Reflect.ownKeys(input.plans).length !== input.plans.length + 1
	)
		throw invalid();
	let prior = "";
	const plans: { before: Uint8Array; after: Uint8Array }[] = [];
	for (let index = 0; index < input.plans.length; index++) {
		const descriptor = Object.getOwnPropertyDescriptor(input.plans, String(index));
		if (
			!descriptor ||
			!("value" in descriptor) ||
			!descriptor.enumerable ||
			!isClosedDurableIssuanceRecord(descriptor.value, ["before", "after"])
		)
			throw invalid();
		// Read-only views of the shared verified plans; only this call's byte copies escape.
		const verifiedBefore = verifiedRetirementPlan(descriptor.value.before),
			before = verifiedBefore.plan;
		const verifiedAfter = verifiedRetirementPlan(descriptor.value.after),
			after = verifiedAfter.plan;
		const address = JSON.stringify([before.scope.objectId, before.scope.author]);
		if (
			address <= prior ||
			before.scope.objectId !== after.scope.objectId ||
			before.scope.author !== after.scope.author ||
			before.revision === Number.MAX_SAFE_INTEGER ||
			after.revision !== before.revision + 1 ||
			after.fenceSequence !== before.fenceSequence ||
			after.entries.length >= before.entries.length
		)
			throw invalid();
		prior = address;
		plans.push(Object.freeze({ before: verifiedBefore.bytes, after: verifiedAfter.bytes }));
	}
	return Object.freeze({
		kind: "v3-issuance-retirement-plan-rewrite-1",
		sourceImageDigest: digest(input.sourceImageDigest),
		targetImageDigest: digest(input.targetImageDigest),
		plans: Object.freeze(plans),
	});
}
/** Rule A digest form: one record per changed author plan, ordered by author. */
function captureIssuanceRetirementPlanRewriteDigests(
	input: Readonly<Record<string, unknown>>
): DurableIssuanceRetirementPlanRewriteDigests {
	const plans = input.plans;
	if (
		!Array.isArray(plans) ||
		Object.getPrototypeOf(plans) !== Array.prototype ||
		plans.length === 0 ||
		plans.length > ISSUANCE_RETIREMENT_LIMITS.maxRows ||
		Reflect.ownKeys(plans).length !== plans.length + 1
	)
		throw invalid();
	let prior: string | undefined;
	const captured: { author: string; beforeDigest: string; afterDigest: string }[] = [];
	for (let index = 0; index < plans.length; index++) {
		const descriptor = Object.getOwnPropertyDescriptor(plans, String(index));
		if (
			!descriptor ||
			!("value" in descriptor) ||
			!descriptor.enumerable ||
			!isClosedDurableIssuanceRecord(descriptor.value, ["author", "beforeDigest", "afterDigest"]) ||
			!isValidDurableScopeField(descriptor.value.author)
		)
			throw invalid();
		const author = descriptor.value.author;
		if (prior !== undefined && JSON.stringify(author) <= JSON.stringify(prior)) throw invalid();
		prior = author;
		const beforeDigest = digest(descriptor.value.beforeDigest),
			afterDigest = digest(descriptor.value.afterDigest);
		if (beforeDigest === afterDigest) throw invalid();
		captured.push(Object.freeze({ author, beforeDigest, afterDigest }));
	}
	return Object.freeze({
		kind: "v3-issuance-retirement-plan-rewrite-2",
		sourceImageDigest: digest(input.sourceImageDigest),
		targetImageDigest: digest(input.targetImageDigest),
		plans: Object.freeze(captured),
	});
}

/** The exact digest of one canonical plan image, bound by rule A's digest form and side row. */
export function issuanceRetirementPlanDigest(bytes: Uint8Array): string {
	return issuanceRetirementHex(hashDomain("ts-drp/issuance-retirement-plan/v1", bytes));
}

/**
 * Rule H: the epoch at or below which a preparation retires every row it does not list.
 * @param p - A captured preparation.
 * @returns floorEpoch for a control-2 preparation, throughEpoch for a legacy one.
 */
export function issuanceRetirementFloor(
	p: Pick<DurableIssuanceRetirementPreparation, "throughEpoch" | "floorEpoch">
): number {
	return p.floorEpoch ?? p.throughEpoch;
}

/**
 *
 * @param input - Untrusted closed input.
 * @returns The detached owner result or a typed refusal.
 */
export function captureIssuanceRetirementPreparation(input: unknown): DurableIssuanceRetirementPreparation {
	const hasRewrite = typeof input === "object" && input !== null && Object.hasOwn(input, "planRewrite");
	const hasFloor = typeof input === "object" && input !== null && Object.hasOwn(input, "floorEpoch");
	if (
		!isClosedDurableIssuanceRecord(input, [
			"decisionDigest",
			"sourceProofDigest",
			"throughEpoch",
			"protectedRecords",
			...(hasFloor ? ["floorEpoch"] : []),
			...(hasRewrite ? ["planRewrite"] : []),
		])
	)
		throw invalid();
	const records = input.protectedRecords;
	if (
		!Array.isArray(records) ||
		Object.getPrototypeOf(records) !== Array.prototype ||
		records.length > ISSUANCE_RETIREMENT_LIMITS.maxRows ||
		Reflect.ownKeys(records).length !== records.length + 1
	)
		throw invalid();
	const holes: DurableIssuanceRetirementHole[] = [];
	for (let i = 0; i < records.length; i++) {
		const d = Object.getOwnPropertyDescriptor(records, String(i));
		if (
			!d ||
			!("value" in d) ||
			!d.enumerable ||
			!isClosedDurableIssuanceRecord(d.value, ["author", "authorSequence", "digest"]) ||
			!isValidDurableScopeField(d.value.author)
		)
			throw invalid();
		const h = Object.freeze({
			author: d.value.author,
			authorSequence: integer(d.value.authorSequence),
			digest: digest(d.value.digest),
		});
		if (
			holes.some((p) => p.author === h.author && p.authorSequence === h.authorSequence) ||
			(holes[i - 1] && key(holes[i - 1] as DurableIssuanceRetirementHole) >= key(h))
		)
			throw invalid();
		holes.push(h);
	}
	const throughEpoch = integer(input.throughEpoch);
	const floorEpoch = hasFloor ? integer(input.floorEpoch) : undefined;
	const planRewrite = hasRewrite ? captureIssuanceRetirementPlanRewrite(input.planRewrite) : undefined;
	// A control-2 preparation (it has a floor) carries only the digest rewrite; a legacy one only the
	// inline-bytes rewrite. Its floor never passes its cut.
	if (
		(floorEpoch !== undefined && floorEpoch > throughEpoch) ||
		(planRewrite !== undefined && (planRewrite.kind === "v3-issuance-retirement-plan-rewrite-2") !== hasFloor)
	)
		throw invalid();
	const result = Object.freeze({
		decisionDigest: digest(input.decisionDigest),
		sourceProofDigest: digest(input.sourceProofDigest),
		throughEpoch,
		...(floorEpoch === undefined ? {} : { floorEpoch }),
		protectedRecords: Object.freeze(holes),
		...(planRewrite === undefined ? {} : { planRewrite }),
	});
	canonicalWidth(result, {
		maxBytes: ISSUANCE_RETIREMENT_LIMITS.maxBytes,
		maxDepth: 9,
		maxItems: ISSUANCE_RETIREMENT_LIMITS.maxRows * 8,
	});
	return result;
}
function advanceAllowed(
	prior: DurableIssuanceRetirementPreparation,
	next: DurableIssuanceRetirementPreparation
): boolean {
	// Every newly retained old address must already be a retained hole. Newly obsolete epoch
	// holes are checked against the original canonical native row by the backend capture. The floor
	// is monotone too: a row the completed floor retired never comes back above a lower one.
	return next.throughEpoch >= prior.throughEpoch && issuanceRetirementFloor(next) >= issuanceRetirementFloor(prior);
}
/**
 *
 * @param value - Native complete carrier.
 * @returns The detached owner result or a typed refusal.
 */
/** Original native field owner; scalar resource slots do not authorize a control. The kind is
 * control-2 exactly when a preparation has a floor (rule H, rule A), so a store that never
 * prepared under this code keeps writing the legacy control-1 bytes. */
export function issuanceRetirementControlFields<O, I, R, S, A, C>(
	input: Readonly<{
		objectId: O;
		incarnation: I;
		revision: R;
		sequence: S;
		active: A;
		completed: C;
	}>
): {
	kind: DurableIssuanceRetirementControlKind;
	objectId: O;
	incarnation: I;
	revision: R;
	sequence: S;
	active: A;
	completed: C;
} {
	return {
		kind: issuanceRetirementControlKind(input.active, input.completed),
		objectId: input.objectId,
		incarnation: input.incarnation,
		revision: input.revision,
		sequence: input.sequence,
		active: input.active,
		completed: input.completed,
	};
}
/**
 * The control format its preparations need: control-2 when any preparation has a floor.
 * @param active - The active slot (its preparation is read when present).
 * @param completed - The completed preparation.
 * @returns The control kind.
 */
export function issuanceRetirementControlKind(
	active: unknown,
	completed: unknown
): DurableIssuanceRetirementControlKind {
	const preparation = typeof active === "object" && active !== null ? Reflect.get(active, "preparation") : undefined;
	const floored = (value: unknown): boolean =>
		typeof value === "object" && value !== null && Object.hasOwn(value, "floorEpoch");
	return floored(preparation) || floored(completed)
		? "v3-issuance-retirement-control-2"
		: "v3-issuance-retirement-control-1";
}
export function captureIssuanceRetirementControl(value: unknown): DurableIssuanceRetirementControl {
	if (
		!isClosedDurableIssuanceRecord(value, [
			"kind",
			"objectId",
			"incarnation",
			"revision",
			"sequence",
			"active",
			"completed",
		]) ||
		(value.kind !== "v3-issuance-retirement-control-1" && value.kind !== "v3-issuance-retirement-control-2")
	)
		throw invalid();
	const objectId = captureIssuanceRetirementObject({ objectId: value.objectId });
	const sequence = integer(value.sequence);
	const completed = value.completed === null ? null : captureIssuanceRetirementPreparation(value.completed);
	let active: DurableIssuanceRetirementControl["active"] = null;
	if (value.active !== null) {
		if (
			!isClosedDurableIssuanceRecord(value.active, ["sequence", "preparation"]) ||
			value.active.sequence !== sequence ||
			sequence === 0
		)
			throw invalid();
		active = Object.freeze({ sequence, preparation: captureIssuanceRetirementPreparation(value.active.preparation) });
	}
	if (active && completed && !advanceAllowed(completed, active.preparation)) throw invalid();
	return Object.freeze(
		issuanceRetirementControlFields({
			objectId,
			incarnation: digest(value.incarnation),
			revision: integer(value.revision),
			sequence,
			active,
			completed,
		})
	);
}
/**
 *
 * @param control - Actual native complete control.
 * @returns The detached owner result or a typed refusal.
 */
export function encodeIssuanceRetirementControl(control: DurableIssuanceRetirementControl): Uint8Array {
	return encodeCanonical(captureIssuanceRetirementControl(control), {
		maxBytes: ISSUANCE_RETIREMENT_LIMITS.maxBytes,
		maxDepth: 12,
		maxItems: ISSUANCE_RETIREMENT_LIMITS.maxRows * 16 + 64,
	});
}
/**
 *
 * @param value - Native complete carrier.
 * @returns The detached owner result or a typed refusal.
 */
export function decodeIssuanceRetirementControl(value: unknown): DurableIssuanceRetirementControl {
	if (
		!(value instanceof Uint8Array) ||
		value.byteLength > ISSUANCE_RETIREMENT_LIMITS.maxBytes ||
		(typeof SharedArrayBuffer !== "undefined" && value.buffer instanceof SharedArrayBuffer)
	)
		throw invalid();
	const own = new Uint8Array(value);
	return detachIssuanceRetirementControl(
		verifiedControls.verify(own, () => {
			const controlMaxItems = ISSUANCE_RETIREMENT_LIMITS.maxRows * 16 + 64;
			const decoded = decodeCanonicalExactness(own, {
				maxBytes: ISSUANCE_RETIREMENT_LIMITS.maxBytes,
				maxDepth: 12,
			});
			const control = captureIssuanceRetirementControl(decoded.value);
			if (
				!(decoded.exact && own.byteLength <= controlMaxItems && canonicalValuesEqual(control, decoded.value)) &&
				!issuanceRetirementBytesEqual(own, encodeIssuanceRetirementControl(control))
			)
				throw invalid();
			return control;
		})
	);
}
function detachIssuanceRetirementPreparation(
	p: DurableIssuanceRetirementPreparation
): DurableIssuanceRetirementPreparation {
	// Frozen digests and protected records are shared; only the embedded plan bytes are mutable.
	const rewrite = p.planRewrite;
	if (rewrite === undefined || rewrite.kind === "v3-issuance-retirement-plan-rewrite-2") return Object.freeze({ ...p });
	return Object.freeze({
		...p,
		planRewrite: Object.freeze({
			...rewrite,
			plans: Object.freeze(
				rewrite.plans.map((plan) =>
					Object.freeze({ before: new Uint8Array(plan.before), after: new Uint8Array(plan.after) })
				)
			),
		}),
	});
}
/** Fresh frozen control around shared frozen leaves and freshly copied plan bytes. */
function detachIssuanceRetirementControl(control: DurableIssuanceRetirementControl): DurableIssuanceRetirementControl {
	return Object.freeze({
		...control,
		active:
			control.active === null
				? null
				: Object.freeze({
						...control.active,
						preparation: detachIssuanceRetirementPreparation(control.active.preparation),
					}),
		completed: control.completed === null ? null : detachIssuanceRetirementPreparation(control.completed),
	});
}
/**
 *
 * @param a - First exact byte image.
 * @param b - Second exact byte image.
 * @returns The detached owner result or a typed refusal.
 */
export function issuanceRetirementBytesEqual(a: Uint8Array, b: Uint8Array): boolean {
	return issuanceExactBytesEqual(a, b);
}
/**
 *
 * @param control - Actual native complete control.
 * @param scope - Original issuance scope.
 * @param sequence - Original cross-epoch author ordinal.
 * @param preimage - Original canonical issued bytes.
 * @param rowDigest - Original issued-row digest.
 * @returns The detached owner result or a typed refusal.
 */
export function issuanceRetirementAllows(
	control: DurableIssuanceRetirementControl | null,
	scope: DurableIssueScope,
	sequence: number,
	preimage: Uint8Array,
	rowDigest: Uint8Array
): boolean {
	if (control === null) return true;
	const decoded = decodeDurableIssuancePreimage(preimage, scope, sequence);
	if (!decoded || control.objectId !== scope.objectId) return false;
	const allows = (p: DurableIssuanceRetirementPreparation | null): boolean =>
		p === null ||
		decoded.epoch > issuanceRetirementFloor(p) ||
		p.protectedRecords.some(
			(h) => h.author === scope.author && h.authorSequence === sequence && h.digest === issuanceRetirementHex(rowDigest)
		);
	return allows(control.completed) && allows(control.active?.preparation ?? null);
}
/**
 *
 * @param control - Actual native complete control.
 * @returns The detached owner result or a typed refusal.
 */
export function advanceIssuanceRetirementControl(
	control: DurableIssuanceRetirementControl
): DurableIssuanceRetirementControl {
	if (control.revision === Number.MAX_SAFE_INTEGER)
		throw issuanceRetirementRefusal("issuance retirement revision exhausted");
	return captureIssuanceRetirementControl({ ...control, revision: control.revision + 1 });
}
/**
 * One retirement row's canonical facts under the row limits (maxDepth 16, maxItems maxRows * 32, the
 * caller's maxBytes): its width, its exact bytes when asked for, and whether it is nested deeper than
 * 14 (a whole image, two levels above its rows, then refuses it). Up to its first failure an encode at
 * depth 14 walks exactly as one at 16, so only a row deeper than 14 is walked again at 16; every refusal
 * is the depth-16 encode's own. The width form encodes nothing (canonicalWidth).
 */
export interface IssuanceRetirementRowFact {
	readonly width: number;
	readonly deep: boolean;
	readonly bytes?: Uint8Array;
}
/**
 * The canonical facts of one retirement row, as the row census charges it.
 * @param row - One census row.
 * @param maxBytes - The census's byte limit for the row.
 * @param bytes - Whether the row's exact bytes are needed (an image follows); else only its width.
 * @returns The row's width, depth flag and (when asked) bytes.
 */
export function issuanceRetirementRowFact(row: unknown, maxBytes: number, bytes: boolean): IssuanceRetirementRowFact {
	const limits =
		maxBytes === ISSUANCE_RETIREMENT_ROW_LIMITS.maxBytes
			? ISSUANCE_RETIREMENT_ROW_LIMITS
			: { ...ISSUANCE_RETIREMENT_ROW_LIMITS, maxBytes };
	const probe =
		maxBytes === ISSUANCE_RETIREMENT_ROW_LIMITS.maxBytes
			? ISSUANCE_RETIREMENT_ROW_PROBE_LIMITS
			: { ...limits, maxDepth: 14 };
	try {
		if (!bytes) return { width: canonicalWidth(row, probe), deep: false };
		const encoded = encodeCanonicalSized(row, probe);
		return { width: encoded.byteLength, deep: false, bytes: encoded };
	} catch (error) {
		if (!(error instanceof CanonicalEncodingError) || error.message !== CANONICAL_DEPTH_MESSAGE) throw error;
	}
	if (!bytes) return { width: canonicalWidth(row, limits), deep: true };
	const encoded = encodeCanonicalSized(row, limits);
	return { width: encoded.byteLength, deep: true, bytes: encoded };
}

// The row facts a caller took of row objects it owns and never mutates, by object identity, for the duration of
// one synchronous call (withIssuanceRetirementRowFacts). Every image and gate computed inside that call takes a
// listed row's fact in place of measuring it again; a row not listed (a new or changed object) is measured. A fact
// is a pure function of its row's content, so it equals a fresh measurement while the object is unchanged
// (formal/issuance-retirement-row-fact-scope.qnt: the scope ends with the call; facts are keyed by object, never
// by position).
let scopedRowFacts: WeakMap<object, IssuanceRetirementRowFact> | undefined;

/**
 * Indexes a census's own facts by the row objects they were taken of.
 * @param rows - The census rows (never mutated while the index is used).
 * @param facts - Their facts in image order (lineages, issued, outbox, plans), as the census took them.
 * @param into - An index to extend (the facts of several row sets of one caller).
 * @returns The index (unchanged when `facts` is misaligned with `rows`).
 */
export function issuanceRetirementRowFactsByRow(
	rows: IssuanceRetirementRows,
	facts: readonly IssuanceRetirementRowFact[],
	into = new WeakMap<object, IssuanceRetirementRowFact>()
): WeakMap<object, IssuanceRetirementRowFact> {
	const all: unknown[] = [...rows.lineages, ...rows.issued, ...rows.outbox, ...rows.plans];
	if (all.length !== facts.length) return into;
	for (let index = 0; index < all.length; index++) {
		const row = all[index];
		if (typeof row === "object" && row !== null) into.set(row, facts[index]);
	}
	return into;
}

/**
 * Runs one synchronous computation with `byRow` as the known facts of those row objects (see scopedRowFacts).
 * A returned promise is not awaited: the scope ends when `run` returns, so later work measures in full.
 * @param byRow - Facts by row object (issuanceRetirementRowFactsByRow); the caller never mutates those rows.
 * @param run - The computation.
 * @returns What `run` returns.
 */
export function withIssuanceRetirementRowFacts<T>(byRow: WeakMap<object, IssuanceRetirementRowFact>, run: () => T): T {
	const outer = scopedRowFacts;
	scopedRowFacts = byRow;
	try {
		return run();
	} finally {
		scopedRowFacts = outer;
	}
}

/**
 *
 * @param rows - Complete bounded native issuance image.
 * @param objectId - Exact addressed object.
 * @param known - Optional facts the row census already took of these very row objects (same order as the
 *   image: lineages, issued, outbox, plans; issuanceRetirementRowFact with bytes), unchanged since: each is
 *   used in place of encoding its row again; a missing, wider-than-the-row-limit or misaligned list is not.
 * @returns The detached owner result or a typed refusal.
 */
export function issuanceRetirementImage(
	rows: IssuanceRetirementRows,
	objectId: string,
	known?: readonly IssuanceRetirementRowFact[]
): DurableIssuanceRetirementImage {
	const { facts, deep } = classifyIssuanceRetirementRows(rows, objectId, true, known);
	const bytes = issuanceRetirementImageBytes(rows, facts, deep);
	return Object.freeze({
		imageDigest: issuanceRetirementHex(hashDomain("ts-drp/issuance-retirement-image/v1", bytes)),
		logicalBytes: bytes.length,
		lineageCount: rows.lineages.length,
		issuedCount: rows.issued.length,
		outboxCount: rows.outbox.length,
		planCount: rows.plans.length,
	});
}

const ISSUANCE_RETIREMENT_ROW_LIMITS = Object.freeze({
	maxBytes: ISSUANCE_RETIREMENT_LIMITS.maxBytes,
	maxDepth: 16,
	maxItems: ISSUANCE_RETIREMENT_LIMITS.maxRows * 32,
});
const ISSUANCE_RETIREMENT_ROW_PROBE_LIMITS = Object.freeze({ ...ISSUANCE_RETIREMENT_ROW_LIMITS, maxDepth: 14 });
const ISSUANCE_RETIREMENT_IMAGE_LIMITS = Object.freeze({
	maxBytes: ISSUANCE_RETIREMENT_LIMITS.maxBytes,
	maxDepth: 16,
	maxItems: ISSUANCE_RETIREMENT_LIMITS.maxRows * 128,
});
const ISSUANCE_RETIREMENT_ROW_KEYS = ["lineages", "issued", "outbox", "plans"] as const;
const CANONICAL_DEPTH_MESSAGE = "canonical value exceeds maximum nesting depth";
/** The image record's keys in canonical (encoded-key byte) order, with their exact key bytes. */
const ISSUANCE_RETIREMENT_IMAGE_KEYS = ISSUANCE_RETIREMENT_ROW_KEYS.map((key) => ({
	key,
	bytes: encodeCanonical(key),
})).sort((left, right) => compareBytes(left.bytes, right.bytes));

/**
 * `encodeCanonical(rows, ISSUANCE_RETIREMENT_IMAGE_LIMITS)` from the rows' own bytes, after the row census
 * passed: the record header, then each key and its array (header and row bytes) in canonical key order.
 * Its item limit cannot fail once the census passed (at most maxRows rows, every nested collection
 * bounded tighter per row); its depth limit fails exactly for a row nested more than 14 deep, which the
 * encoder reports before its byte limit. Any other record shape encodes the whole image.
 */
function issuanceRetirementImageBytes(
	rows: IssuanceRetirementRows,
	facts: readonly IssuanceRetirementRowFact[],
	deep: boolean
): Uint8Array {
	if (!issuanceRetirementRowsRecordPlain(rows)) return encodeCanonical(rows, ISSUANCE_RETIREMENT_IMAGE_LIMITS);
	if (deep) throw new CanonicalEncodingError(CANONICAL_DEPTH_MESSAGE);
	const record = rows as unknown as Record<string, readonly unknown[]>;
	const offsets = new Map<string, number>();
	let offset = 0,
		width = 1 + unsignedVaruintWidth(ISSUANCE_RETIREMENT_ROW_KEYS.length);
	for (const key of ISSUANCE_RETIREMENT_ROW_KEYS) {
		offsets.set(key, offset);
		const count = record[key].length;
		offset += count;
		width += canonicalKeyWidth(key) + 1 + unsignedVaruintWidth(count);
	}
	for (const fact of facts) width += fact.width;
	if (width > ISSUANCE_RETIREMENT_LIMITS.maxBytes)
		throw new CanonicalEncodingError("canonical value exceeds byte limit");
	const output = new Uint8Array(width);
	let at = 0;
	const varuint = (value: number): void => {
		while (value >= 0x80) {
			output[at++] = value % 0x80 | 0x80;
			value = Math.floor(value / 0x80);
		}
		output[at++] = value;
	};
	output[at++] = 0x08;
	varuint(ISSUANCE_RETIREMENT_ROW_KEYS.length);
	for (const { key, bytes } of ISSUANCE_RETIREMENT_IMAGE_KEYS) {
		output.set(bytes, at);
		at += bytes.byteLength;
		const count = record[key].length,
			first = offsets.get(key);
		if (first === undefined) throw invalid();
		output[at++] = 0x07;
		varuint(count);
		for (let index = first; index < first + count; index++) {
			const rowBytes = facts[index].bytes;
			if (rowBytes === undefined) throw invalid();
			output.set(rowBytes, at);
			at += rowBytes.byteLength;
		}
	}
	if (at !== width) throw new TypeError("issuance retirement image composition length changed");
	return output;
}

/**
 * The gate form of {@link issuanceRetirementImage} for callers that discard the image: it throws
 * exactly when issuanceRetirementImage throws, with the same message at the same check, and
 * otherwise returns the image's logicalBytes, without encoding anything (row widths only) or hashing.
 * The whole image's width composes from its rows' (see issuanceRetirementImageBytes); any other
 * record shape takes the whole-image path.
 * @param rows - The census rows, as for issuanceRetirementImage.
 * @param objectId - The object, as for issuanceRetirementImage.
 * @param known - Optional census facts of these very rows, as for issuanceRetirementImage (widths suffice).
 * @returns The whole image's canonical byte length.
 */
export function issuanceRetirementImageBound(
	rows: IssuanceRetirementRows,
	objectId: string,
	known?: readonly IssuanceRetirementRowFact[]
): number {
	const { charge, deep } = classifyIssuanceRetirementRows(rows, objectId, false, known);
	if (!issuanceRetirementRowsRecordPlain(rows)) return canonicalWidth(rows, ISSUANCE_RETIREMENT_IMAGE_LIMITS);
	if (deep) throw new CanonicalEncodingError(CANONICAL_DEPTH_MESSAGE);
	const width = issuanceRetirementImageWidth(rows, charge);
	if (width > ISSUANCE_RETIREMENT_LIMITS.maxBytes)
		throw new CanonicalEncodingError("canonical value exceeds byte limit");
	return width;
}

/**
 * Whether the census record is the plain record of exactly the four row arrays (the compositional width applies).
 * @param rows - The census rows.
 * @returns Whether the record is plain.
 */
function issuanceRetirementRowsRecordPlain(rows: IssuanceRetirementRows): boolean {
	const record = rows as unknown as Record<string, unknown>;
	const keys = Object.keys(record);
	return (
		Object.getPrototypeOf(record) === Object.prototype &&
		Object.getOwnPropertySymbols(record).length === 0 &&
		keys.length === ISSUANCE_RETIREMENT_ROW_KEYS.length &&
		ISSUANCE_RETIREMENT_ROW_KEYS.every((key) => {
			const descriptor = Object.getOwnPropertyDescriptor(record, key);
			return (
				descriptor !== undefined &&
				descriptor.enumerable === true &&
				Object.hasOwn(descriptor, "value") &&
				Array.isArray(descriptor.value)
			);
		})
	);
}

/**
 * The whole image's canonical width from its rows' summed widths: the record and array headers plus the per-row
 * widths (canonical encoding is compositional). For a plain census record only.
 * @param rows - The census rows.
 * @param charge - The sum of the rows' canonical widths.
 * @returns The image's canonical byte length.
 */
function issuanceRetirementImageWidth(rows: IssuanceRetirementRows, charge: number): number {
	const record = rows as unknown as Record<string, unknown>;
	let width = 1 + unsignedVaruintWidth(ISSUANCE_RETIREMENT_ROW_KEYS.length) + charge;
	for (const key of ISSUANCE_RETIREMENT_ROW_KEYS)
		width += canonicalKeyWidth(key) + 1 + unsignedVaruintWidth((record[key] as unknown[]).length);
	return width;
}

/** The row census and classification shared by the image and its gate form (checks in order:
 * row count, per-row width with a running byte charge, scope, lineage, issued row and plan
 * classification). Each row is measured once (issuanceRetirementRowFact: bytes when the image needs
 * them, else its width only), or taken from the census's own facts of the same row objects. Also
 * reports whether some row is nested deeper than the whole image allows; the per-row result and
 * every refusal stay exactly the original's (a per-row encode under the row limits). */
function classifyIssuanceRetirementRows(
	rows: IssuanceRetirementRows,
	objectId: string,
	needBytes: boolean,
	known?: readonly IssuanceRetirementRowFact[]
): { charge: number; deep: boolean; facts: IssuanceRetirementRowFact[] } {
	const all = [...rows.lineages, ...rows.issued, ...rows.outbox, ...rows.plans];
	if (all.length > ISSUANCE_RETIREMENT_LIMITS.maxRows)
		throw issuanceRetirementRefusal("issuance retirement census exceeds bound");
	const usable = known !== undefined && known.length === all.length ? known : undefined;
	let charge = 0,
		deep = false;
	const facts: IssuanceRetirementRowFact[] = [];
	for (let index = 0; index < all.length; index++) {
		const row: unknown = all[index];
		let fact =
			usable?.[index] ??
			(scopedRowFacts !== undefined && typeof row === "object" && row !== null ? scopedRowFacts.get(row) : undefined);
		// A census fact wider than the row limit, or without bytes the image needs, is measured again: the
		// row limit's refusal is then the encoder's own.
		if (
			fact !== undefined &&
			(fact.width > ISSUANCE_RETIREMENT_ROW_LIMITS.maxBytes || (needBytes && fact.bytes === undefined))
		)
			fact = undefined;
		fact ??= issuanceRetirementRowFact(row, ISSUANCE_RETIREMENT_ROW_LIMITS.maxBytes, needBytes);
		facts.push(fact);
		charge += fact.width;
		deep ||= fact.deep;
		if (charge > ISSUANCE_RETIREMENT_LIMITS.maxBytes)
			throw issuanceRetirementRefusal("issuance retirement image exceeds bound");
	}
	if (
		rows.lineages.some((l) => l.objectId !== objectId) ||
		rows.issued.some((r) => r.objectId !== objectId) ||
		rows.outbox.some((r) => r.objectId !== objectId) ||
		rows.plans.some((p) => p.scope.objectId !== objectId)
	)
		throw invalid();
	for (const l of rows.lineages) {
		const effectiveNext = l.sequenceBlockIssuedThrough ?? l.next;
		if (l.pendingUnsigned !== undefined) {
			const pending = captureIssuancePendingUnsignedIntent(l.pendingUnsigned, {
				objectId: l.objectId,
				author: l.author,
			});
			if (l.exhausted || pending.authorSequence !== effectiveNext)
				throw issuanceRetirementRefusal("issuance pending ordinal differs from lineage");
		}
		const issued = rows.issued.filter((r) => r.author === l.author),
			outbox = rows.outbox.filter((r) => r.author === l.author);
		const gapCount = l.sequenceBlockGapCount ?? 0;
		if (
			l.sequenceBlockIssuedThrough !== undefined &&
			(!Number.isSafeInteger(l.sequenceBlockIssuedThrough) ||
				l.sequenceBlockIssuedThrough < 0 ||
				l.sequenceBlockIssuedThrough > l.next)
		) {
			throw issuanceRetirementRefusal("issuance retirement sequence block watermark invalid");
		}
		if (l.sequenceBlockGapCount !== undefined && (!Number.isSafeInteger(gapCount) || gapCount < 0)) {
			throw issuanceRetirementRefusal("issuance retirement sequence block gap count invalid");
		}
		const count =
			effectiveNext +
			(l.exhausted ? 1 : 0) -
			(l.prunedThroughAuthorSequence === null ? 0 : l.prunedThroughAuthorSequence + 1) -
			gapCount;
		if (count !== issued.length || outbox.length !== issued.length)
			throw issuanceRetirementRefusal("issuance retirement has incomplete lineage");
	}
	for (const r of rows.issued) {
		const l = rows.lineages.find((l) => l.author === r.author);
		const out = rows.outbox.find((o) => o.author === r.author && o.authorSequence === r.authorSequence);
		if (
			!l ||
			!out ||
			!durableIssuanceLineageConsumed(l, r.authorSequence) ||
			durableIssuanceAddressIsPruned(l.prunedThroughAuthorSequence, r.authorSequence) ||
			!issuanceRetirementBytesEqual(r.digest, out.digest) ||
			!decodeDurableIssuancePreimage(r.canonicalPreimageBytes, r, r.authorSequence)
		)
			throw issuanceRetirementRefusal("issuance retirement row is unclassified");
	}
	classifyIssuanceRetirementPlans(
		rows.plans,
		objectId,
		(author) => rows.lineages.find((l) => l.author === author),
		(author, sequence) => rows.issued.find((r) => r.author === author && r.authorSequence === sequence)
	);
	return { charge, deep, facts };
}

/**
 * The plan classification of {@link classifyIssuanceRetirementRows}, shared with the remembered width facts (delta Q4a).
 * @param plans - The census plans.
 * @param objectId - The addressed object.
 * @param lineageOf - The first lineage of an author, as the census's own `find` answers it.
 * @param issuedAt - The first issued row at an address, as the census's own `find` answers it.
 */
function classifyIssuanceRetirementPlans(
	plans: IssuanceRetirementRows["plans"],
	objectId: string,
	lineageOf: (author: string) => IssuanceRetirementRows["lineages"][number] | undefined,
	issuedAt: (author: string, sequence: number) => IssuanceRetirementRows["issued"][number] | undefined
): void {
	for (const p of plans) {
		const lineage = lineageOf(p.scope.author);
		// Before its first target fence, a migrated author has a plan and no lineage here. Its
		// entries then name only sources outside this object: an external source, or an
		// inherited source whose operation the target creator imported into this object.
		// An author who never wrote in the source has an empty plan: it names nothing, so
		// nothing in it can need a lineage.
		if (
			!lineage &&
			!(
				p.fenceSequence === null &&
				p.entries.every(
					(entry) =>
						entry.replacementSequence === null &&
						(entry.replacementProgress === undefined || entry.replacementProgress.chunks.length === 0) &&
						((entry.sourceObjectId !== undefined && entry.sourceObjectId !== objectId) ||
							(entry.disposition === "inherited" &&
								entry.inheritance !== undefined &&
								entry.inheritance.targetObjectId === objectId &&
								entry.inheritance.sourceObjectId !== objectId))
				)
			)
		)
			throw issuanceRetirementRefusal("issuance retirement plan has no lineage");
		for (const entry of p.entries) {
			// This retained external identity grants neither admission nor completion.
			// Shared migration custody reopens and charges the exact original native
			// source before any irreversible target effect.
			if (entry.sourceObjectId !== undefined) {
				if (entry.sourceObjectId === objectId)
					throw issuanceRetirementRefusal("issuance external source scope is invalid");
				continue;
			}
			// An authenticated migration retains the ORIGINAL external source identity.
			// Its ordinal is not a row address in this target image (even when authors
			// and ordinals collide). The shared held census authenticates and charges
			// that source and the target record before any fence/delivery/reclamation.
			if (entry.disposition === "inherited") {
				if (
					entry.inheritance === undefined ||
					entry.inheritance.targetObjectId !== objectId ||
					entry.inheritance.sourceObjectId === objectId
				)
					throw issuanceRetirementRefusal("issuance inherited source scope is unclassified");
				continue;
			}
			const row = issuedAt(p.scope.author, entry.sourceSequence);
			if (
				row
					? !issuanceRetirementBytesEqual(row.digest, entry.sourceDigest)
					: lineage === undefined ||
						!durableIssuanceAddressIsPruned(lineage.prunedThroughAuthorSequence, entry.sourceSequence) ||
						!settlementPlanPermitsAuthenticatedPruning(p)
			)
				throw issuanceRetirementRefusal("issuance retirement plan source is unclassified");
		}
	}
}

type RetirementIssuedRow = IssuanceRetirementRows["issued"][number];

function retirementKeepsRow(
	control: DurableIssuanceRetirementControl | null,
	p: DurableIssuanceRetirementPreparation,
	row: RetirementIssuedRow
): boolean {
	const epoch = decodeDurableIssuancePreimage(row.canonicalPreimageBytes, row, row.authorSequence)?.epoch;
	if (epoch === undefined) throw issuanceRetirementRefusal("issuance retirement row is unclassified");
	return (
		issuanceRetirementAllows(control, row, row.authorSequence, row.canonicalPreimageBytes, row.digest) &&
		(epoch > issuanceRetirementFloor(p) ||
			p.protectedRecords.some(
				(hole) =>
					hole.author === row.author &&
					hole.authorSequence === row.authorSequence &&
					hole.digest === issuanceRetirementHex(row.digest)
			))
	);
}

function retirementLocalSource(
	plan: SettlementPlan,
	entry: SettlementPlan["entries"][number],
	rows: IssuanceRetirementRows
): RetirementIssuedRow | undefined {
	if (entry.sourceObjectId !== undefined || entry.disposition === "inherited") return undefined;
	const row = rows.issued.find(
		(value) => value.author === plan.scope.author && value.authorSequence === entry.sourceSequence
	);
	if (row !== undefined && !issuanceRetirementBytesEqual(row.digest, entry.sourceDigest))
		throw issuanceRetirementRefusal("issuance retirement plan source digest changed");
	return row;
}

function retirementEntryOwnsTerminalSourceProof(entry: SettlementPlan["entries"][number]): boolean {
	return (
		entry.sourceContextDigest !== undefined && (entry.disposition === "committed" || entry.disposition === "expire")
	);
}

const AUTHOR_FENCE_ACTION = "$drp.author-fence.v1";

/** A retained FENCE: the author's own signed `$drp.author-fence.v1` no-op whose
 * `fenceSequence` is its own ordinal, kept as an `expire` entry with no resolution
 * once it stops being the plan's current fence. It has no intent to reissue, rebase
 * or abandon, so it never gains a resolution (the transition law forbids one). */
function retirementEntryIsRetainedFence(
	plan: SettlementPlan,
	entry: SettlementPlan["entries"][number],
	rows: IssuanceRetirementRows
): boolean {
	if (
		entry.sourceObjectId !== undefined ||
		entry.inheritance !== undefined ||
		entry.disposition !== "expire" ||
		entry.replacementSequence !== null ||
		entry.replacementProgress !== undefined ||
		entry.sourceContextDigest === undefined ||
		entry.sourceResolutionDigest !== undefined
	)
		return false;
	const row = retirementLocalSource(plan, entry, rows);
	if (row === undefined) return false;
	const vertex = decodeCanonical(row.canonicalPreimageBytes);
	if (typeof vertex !== "object" || vertex === null || Array.isArray(vertex)) return false;
	const operation: unknown = Reflect.get(vertex, "operation");
	return (
		typeof operation === "object" &&
		operation !== null &&
		!Array.isArray(operation) &&
		Reflect.get(operation, "action") === AUTHOR_FENCE_ACTION &&
		Reflect.get(operation, "version") === 1 &&
		Reflect.get(operation, "fenceSequence") === entry.sourceSequence
	);
}

/** Releasing a removed author's retained FENCE (FENCE-DESIGN.md candidate A; model
 * formal/removed-author-fence-release.qnt). Structural clauses owned by this law:
 * R1 the plan has no current fence (a fully removed author has no Writer grant and
 * therefore issues none; a later fence makes the ordinary rule apply instead) and
 * R2 every other entry carries an authenticated terminal resolution or is itself a
 * retained fence: nothing is left to rebase, reissue or abandon below it. The row
 * then stays only while the original owner protects it (R3: rollback window, replay
 * scope, physical journal consumer). Release never touches the durable lineage.
 *
 * Version gate (owner decision G0): no wire or storage-format change and no schema
 * version bump. Upgrading is transparent (an older store releases its fence at the
 * next retirement). Downgrading after a release is UNSUPPORTED: an older build
 * reopens the store but fails closed on its first install ("issuance retirement
 * retained plan dependency is absent or permanently retired"), because it still
 * expects the released fence to be protected. Measured by
 * tests/removed-author-fence-release-version-native.test.ts. */
function retirementFenceIsReleasable(
	plan: SettlementPlan,
	entry: SettlementPlan["entries"][number],
	rows: IssuanceRetirementRows
): boolean {
	return (
		plan.fenceSequence === null &&
		retirementEntryIsRetainedFence(plan, entry, rows) &&
		plan.entries.every(
			(other) =>
				other === entry ||
				settlementEntryHasAuthenticatedTerminalResolution(other) ||
				retirementEntryIsRetainedFence(plan, other, rows)
		) &&
		// Unpublished work the plan does not classify yet is unresolved too, unless its
		// signed local-author expiry terminates it.
		rows.outbox.every(
			(out) =>
				out.objectId !== plan.scope.objectId ||
				out.author !== plan.scope.author ||
				out.publishState === "published" ||
				rows.issued.some(
					(issued) =>
						issued.author === out.author &&
						issued.authorSequence === out.authorSequence &&
						issuanceRowHasAuthenticatedRelease(rows, issued)
				)
		)
	);
}

/**
 * Whether one exact local issued row is a releasable retained FENCE under the plan law.
 * The original hole selector uses it so both owners apply one rule; it grants no
 * retirement by itself (the rollback window and replay guards still decide).
 * @param rows - Complete bounded native issuance image.
 * @param row - The exact issued row.
 * @returns Whether the row is its author's releasable retained FENCE.
 */
export function issuanceRetirementFenceIsReleasable(
	rows: IssuanceRetirementRows,
	row: Readonly<{ objectId: string; author: string; authorSequence: number; digest: Uint8Array }>
): boolean {
	const plan = rows.plans.find((value) => value.scope.objectId === row.objectId && value.scope.author === row.author);
	const entry = plan?.entries.find((value) => settlementEntryNamesOwnRow(value, row.authorSequence));
	return (
		plan !== undefined &&
		entry !== undefined &&
		issuanceRetirementBytesEqual(entry.sourceDigest, row.digest) &&
		retirementFenceIsReleasable(plan, entry, rows)
	);
}

/** Retirement is permanent. An entry whose own completion stands (retirementEntryIsCustody:
 * a retained FENCE, an expiry, a commit, or a replaced source) and whose local source a
 * completed retirement already retired is custody, never a dependency again. The laws that
 * let the source go (FENCE release R1/R2; pruning under a current fence) are judged again at
 * every retirement, and a Writer's epoch-change merge clears its fence and adds new work, so
 * they can turn false afterwards; the closure then tried to protect a row no retirement can
 * protect and every later install refused. Nothing needs the row again: a released fence is
 * never the bounding fence of later work (model removed-author-fence-release,
 * writerReleaseThenWorkTest: unresolvedBounded), and a replaced source's replacement is issued
 * (a portable replacement that still names it keeps it through its own clause above, unchanged).
 * An entry with no completion (rebase or transform with no replacement, manual review) is not
 * covered: a lost source there still refuses. Only the completed control decides (an in-flight
 * preparation grants nothing), and the plan's current fence is never covered here. */
function retirementCustodyAlreadyRetired(
	control: DurableIssuanceRetirementControl | null,
	plan: SettlementPlan,
	entry: SettlementPlan["entries"][number],
	rows: IssuanceRetirementRows
): boolean {
	if (control?.completed == null || plan.fenceSequence === entry.sourceSequence || !retirementEntryIsCustody(entry))
		return false;
	const row = retirementLocalSource(plan, entry, rows);
	return (
		row !== undefined &&
		!issuanceRetirementAllows(
			{ ...control, active: null },
			row,
			row.authorSequence,
			row.canonicalPreimageBytes,
			row.digest
		)
	);
}

/** A completed local entry is custody while the store still holds its source. Logical
 * retirement and the prefix pruner are separate commits, and the creator recovery
 * census classifies every held displaced source by its completed entry, so the entry
 * outlives retirement until its source is pruned. Custody is not a dependency: it
 * neither protects nor requires its source or its replacement. */
function retirementEntryIsCustody(entry: SettlementPlan["entries"][number]): boolean {
	// The entry's own completion only: the author fence a successor install clears and
	// reissues gates whole-plan pruning, not whether this entry completed its source.
	return (
		retirementEntryOwnsTerminalSourceProof(entry) ||
		(entry.sourceObjectId === undefined &&
			entry.disposition !== "inherited" &&
			(entry.disposition === "expire" ||
				entry.disposition === "committed" ||
				(entry.disposition !== "manual-review" && entry.replacementSequence !== null)))
	);
}

function retirementEntryIsRetained(
	control: DurableIssuanceRetirementControl | null,
	p: DurableIssuanceRetirementPreparation,
	plan: SettlementPlan,
	entry: SettlementPlan["entries"][number],
	rows: IssuanceRetirementRows
): boolean {
	if (
		entry.sourceObjectId !== undefined ||
		entry.disposition === "inherited" ||
		(!settlementEntryPermitsSourceRelease(plan.fenceSequence, entry) &&
			!retirementFenceIsReleasable(plan, entry, rows) &&
			!retirementCustodyAlreadyRetired(control, plan, entry, rows))
	)
		return true;
	const source = retirementLocalSource(plan, entry, rows);
	return source !== undefined && retirementKeepsRow(control, p, source);
}

function retirementEntrySequences(entry: SettlementPlan["entries"][number]): readonly number[] {
	return [
		...(entry.replacementSequence === null ? [] : [entry.replacementSequence]),
		...(entry.replacementProgress?.chunks.map((chunk) => chunk.replacementSequence) ?? []),
	];
}

/** Closes selected protection under the surviving plan's dependencies. The fixed point
 * matters when a replacement is itself the source of another retained entry. It never
 * resurrects a permanently retired row or grants retirement eligibility. */
export function closeIssuanceRetirementProtectedRecords(
	input: Readonly<{
		control: DurableIssuanceRetirementControl | null;
		rows: IssuanceRetirementRows;
		throughEpoch: number;
		floorEpoch?: number;
		protectedRecords: readonly DurableIssuanceRetirementHole[];
	}>
): readonly DurableIssuanceRetirementHole[] {
	const { control, rows } = input;
	const holes = new Map(input.protectedRecords.map((hole) => [key(hole), hole]));
	const preparation = (): DurableIssuanceRetirementPreparation => ({
		decisionDigest: "0".repeat(64),
		sourceProofDigest: "0".repeat(64),
		throughEpoch: input.throughEpoch,
		...(input.floorEpoch === undefined ? {} : { floorEpoch: input.floorEpoch }),
		protectedRecords: [...holes.values()],
	});
	const floor = input.floorEpoch ?? input.throughEpoch;
	const protect = (author: string, sequence: number): void => {
		const row = rows.issued.find((value) => value.author === author && value.authorSequence === sequence);
		if (row === undefined || !issuanceRetirementAllows(control, row, sequence, row.canonicalPreimageBytes, row.digest))
			throw issuanceRetirementRefusal("issuance retirement retained plan dependency is absent or permanently retired");
		const epoch = decodeDurableIssuancePreimage(row.canonicalPreimageBytes, row, sequence)?.epoch;
		if (epoch === undefined) throw issuanceRetirementRefusal("issuance retirement dependency epoch is unclassified");
		if (epoch <= floor) {
			const hole = { author, authorSequence: sequence, digest: issuanceRetirementHex(row.digest) };
			holes.set(key(hole), hole);
		}
	};
	let prior: number;
	do {
		prior = holes.size;
		const p = preparation();
		// The original portable verifier still opens its exact native source and plan
		// entry. Keep those consumers until the target itself retires; an embedded
		// descriptor does not independently discharge that native verification law.
		for (const row of rows.issued) {
			if (!retirementKeepsRow(control, p, row)) continue;
			const scanned = scanCanonicalFields(row.canonicalPreimageBytes, SETTLEMENT_SOURCE_SCAN_KEYS);
			if (scanned === undefined || !Object.hasOwn(scanned, "settlementSource")) continue;
			const source: unknown = scanned.settlementSource;
			if (typeof source !== "object" || source === null || Array.isArray(source))
				throw issuanceRetirementRefusal("issuance portable source is malformed");
			const objectId: unknown = Reflect.get(source, "sourceObjectId"),
				author: unknown = Reflect.get(source, "sourceAuthor"),
				sequence: unknown = Reflect.get(source, "sourceSequence"),
				sourceDigest: unknown = Reflect.get(source, "sourceDigest");
			if (
				!isValidDurableScopeField(objectId) ||
				author !== row.author ||
				!isValidDurableAuthorSequence(sequence) ||
				typeof sourceDigest !== "string"
			)
				throw issuanceRetirementRefusal("issuance portable source identity is unclassified");
			const plan = rows.plans.find((value) => value.scope.author === row.author);
			if (objectId !== row.objectId) {
				// Cross-object migration owns its source through a separately held
				// native store. Its ordinal must never alias this target's lineage.
				const entry = plan?.entries.find(
					(value) =>
						value.sourceObjectId === objectId &&
						value.sourceSequence === sequence &&
						retirementEntrySequences(value).includes(row.authorSequence)
				);
				if (entry === undefined || issuanceRetirementHex(entry.sourceDigest) !== sourceDigest)
					throw issuanceRetirementRefusal("issuance portable external source dependency is absent");
				continue;
			}
			if (sequence >= row.authorSequence)
				throw issuanceRetirementRefusal("issuance portable source order is unclassified");
			const original = rows.issued.find((value) => value.author === author && value.authorSequence === sequence);
			const entry = plan?.entries.find(
				(value) =>
					value.sourceObjectId === undefined &&
					value.disposition !== "inherited" &&
					value.sourceSequence === sequence &&
					retirementEntrySequences(value).includes(row.authorSequence)
			);
			if (
				original === undefined ||
				entry === undefined ||
				issuanceRetirementHex(original.digest) !== sourceDigest ||
				!issuanceRetirementBytesEqual(entry.sourceDigest, original.digest)
			)
				throw issuanceRetirementRefusal("issuance portable native source dependency is absent");
			protect(author, sequence);
		}
		for (const plan of rows.plans) {
			// One plan per author survives successor installs with a monotone CAS revision.
			if (plan.fenceSequence !== null) protect(plan.scope.author, plan.fenceSequence);
			for (const entry of plan.entries) {
				if (!retirementEntryIsRetained(control, p, plan, entry, rows)) continue;
				if (entry.sourceObjectId === undefined && entry.disposition !== "inherited") {
					retirementLocalSource(plan, entry, rows);
					protect(plan.scope.author, entry.sourceSequence);
				}
				for (const sequence of retirementEntrySequences(entry)) protect(plan.scope.author, sequence);
				if (plan.fenceSequence === null && entry.inheritance !== undefined) {
					const target = entry.inheritance;
					const row = rows.issued.find(
						(value) =>
							value.objectId === target.targetObjectId &&
							value.author === target.targetAuthor &&
							value.authorSequence === target.targetAuthorSequence
					);
					if (row !== undefined) {
						if (!issuanceRetirementBytesEqual(row.digest, target.targetVertexDigest))
							throw issuanceRetirementRefusal("issuance inherited target digest changed");
						protect(row.author, row.authorSequence);
					}
				}
			}
		}
	} while (holes.size !== prior);
	return captureIssuanceRetirementPreparation({
		...preparation(),
		protectedRecords: [...holes.values()].sort((left, right) =>
			key(left) < key(right) ? -1 : key(left) > key(right) ? 1 : 0
		),
	}).protectedRecords;
}

function issuanceRetirementTargetRows(
	control: DurableIssuanceRetirementControl | null,
	p: DurableIssuanceRetirementPreparation,
	rows: IssuanceRetirementRows
): IssuanceRetirementRows {
	const plans = rows.plans.map((plan) => {
		// A completed entry still classifies its exact physical source (a terminal
		// historical proof, or the completion the recovery census reads) until the
		// prefix pruner removes it. Earlier protected rows can delay that drain beyond
		// this metadata transaction and later issuance. Keeping these bytes is
		// custody, not a protected source hole. A released retained FENCE (an expire
		// entry) is custody too: the recovery walk still authenticates the exact
		// physical no-op through its retained source contract.
		const entries = plan.entries.filter(
			(entry) =>
				retirementEntryIsRetained(control, p, plan, entry, rows) ||
				(retirementEntryIsCustody(entry) && retirementLocalSource(plan, entry, rows) !== undefined)
		);
		if (entries.length === plan.entries.length) return plan;
		if (plan.revision === Number.MAX_SAFE_INTEGER)
			throw issuanceRetirementRefusal("settlement plan revision exhausted");
		const { sourceContexts: _contexts, ...plain } = plan;
		const sourceContexts = settlementSourceContextsForEntries(plan, entries);
		// A record names only owed entries: one whose entry leaves narrows (normalize) in this same rewrite.
		return normalizeSettlementSourceAuthorities({
			...plain,
			revision: plan.revision + 1,
			entries,
			...(sourceContexts === undefined ? {} : { sourceContexts }),
		});
	});
	return { ...rows, plans };
}

/** Constructs the exact bounded plan delta from the original selected rows. The native
 * owner independently repeats this derivation before preparation and atomic commit. */
export function issuanceRetirementPreparationWithPlanRewrite(
	control: DurableIssuanceRetirementControl | null,
	input: DurableIssuanceRetirementPreparation,
	rows: IssuanceRetirementRows
): DurableIssuanceRetirementPreparation {
	const { planRewrite: _prior, ...plain } = captureIssuanceRetirementPreparation(input);
	const objectId = control?.objectId ?? rows.lineages[0]?.objectId ?? rows.plans[0]?.scope.objectId;
	if (objectId === undefined) return captureIssuanceRetirementPreparation(plain);
	const sourceImage = issuanceRetirementImage(rows, objectId);
	const target = issuanceRetirementTargetRows(control, plain, rows);
	const plans = rows.plans
		.flatMap((before, index) => {
			const after = target.plans[index];
			return after === before ? [] : [{ before: retirementPlanBytes(before), after: retirementPlanBytes(after) }];
		})
		.sort((left, right) => {
			const a = verifiedRetirementPlan(left.before).plan.scope,
				b = verifiedRetirementPlan(right.before).plan.scope;
			const ka = JSON.stringify([a.objectId, a.author]),
				kb = JSON.stringify([b.objectId, b.author]);
			return ka < kb ? -1 : ka > kb ? 1 : 0;
		});
	if (plans.length === 0) return captureIssuanceRetirementPreparation(plain);
	const targetImageDigest = issuanceRetirementImage(target, objectId).imageDigest;
	// Rule A: a control-2 preparation names both images by digest only.
	if (plain.floorEpoch !== undefined)
		return captureIssuanceRetirementPreparation({
			...plain,
			planRewrite: {
				kind: "v3-issuance-retirement-plan-rewrite-2",
				sourceImageDigest: sourceImage.imageDigest,
				targetImageDigest,
				plans: plans.map(({ before, after }) => ({
					author: verifiedRetirementPlan(before).plan.scope.author,
					beforeDigest: issuanceRetirementPlanDigest(before),
					afterDigest: issuanceRetirementPlanDigest(after),
				})),
			},
		});
	return captureIssuanceRetirementPreparation({
		...plain,
		planRewrite: {
			kind: "v3-issuance-retirement-plan-rewrite-1",
			sourceImageDigest: sourceImage.imageDigest,
			targetImageDigest,
			plans,
		},
	});
}

const PLAN_BEFORE_KIND = "v3-issuance-retirement-plan-before-1";
/**
 * Rule A's side row: the exact BEFORE plan images of a control-2 preparation, written by the native
 * commit in the same transaction that installs the AFTER plans, and read only to reconstruct the
 * committed source (reconstructIssuanceRetirementSourceRows). The store keeps at most one per object;
 * the next commit replaces or deletes it.
 * @param objectId - The addressed object.
 * @param p - The preparation being committed.
 * @param rows - The complete native rows before the commit.
 * @returns The exact record bytes, or null when the preparation has no digest rewrite.
 */
export function issuanceRetirementPlanBeforeRecord(
	objectId: string,
	p: DurableIssuanceRetirementPreparation,
	rows: IssuanceRetirementRows
): Uint8Array | null {
	const rewrite = captureIssuanceRetirementPreparation(p).planRewrite;
	if (rewrite?.kind !== "v3-issuance-retirement-plan-rewrite-2") return null;
	if (issuanceRetirementImage(rows, objectId).imageDigest !== rewrite.sourceImageDigest)
		throw issuanceRetirementRefusal("issuance retirement rewrite source changed");
	const plans = rewrite.plans.map((change) => {
		const plan = rows.plans.find((value) => value.scope.objectId === objectId && value.scope.author === change.author);
		const bytes = plan === undefined ? undefined : retirementPlanBytes(plan);
		if (bytes === undefined || issuanceRetirementPlanDigest(bytes) !== change.beforeDigest)
			throw issuanceRetirementRefusal("issuance retirement rewrite plan changed");
		return bytes;
	});
	return encodeCanonical(
		{
			kind: PLAN_BEFORE_KIND,
			objectId,
			decisionDigest: p.decisionDigest,
			targetImageDigest: rewrite.targetImageDigest,
			plans,
		},
		{
			maxBytes: ISSUANCE_RETIREMENT_LIMITS.maxBytes,
			maxDepth: 4,
			maxItems: ISSUANCE_RETIREMENT_LIMITS.maxRows * 2 + 16,
		}
	);
}

/**
 * Opens rule A's side row for exactly this completed preparation.
 * @param bytes - The stored side row, or null when the store has none.
 * @param objectId - The addressed object.
 * @param p - The completed control-2 preparation.
 * @returns The BEFORE plan images in the rewrite's order.
 */
export function openIssuanceRetirementPlanBefore(
	bytes: Uint8Array | null,
	objectId: string,
	p: DurableIssuanceRetirementPreparation
): readonly Uint8Array[] {
	const rewrite = p.planRewrite;
	if (
		rewrite?.kind !== "v3-issuance-retirement-plan-rewrite-2" ||
		bytes === null ||
		bytes.byteLength > ISSUANCE_RETIREMENT_LIMITS.maxBytes
	)
		throw issuanceRetirementRefusal("issuance retirement plan before is unavailable");
	const value = decodeCanonical(new Uint8Array(bytes));
	if (
		!isClosedDurableIssuanceRecord(value, ["kind", "objectId", "decisionDigest", "targetImageDigest", "plans"]) ||
		value.kind !== PLAN_BEFORE_KIND ||
		value.objectId !== objectId ||
		value.decisionDigest !== p.decisionDigest ||
		value.targetImageDigest !== rewrite.targetImageDigest ||
		!Array.isArray(value.plans) ||
		value.plans.length !== rewrite.plans.length
	)
		throw issuanceRetirementRefusal("issuance retirement plan before is stale");
	const stored = value.plans as readonly unknown[];
	return Object.freeze(
		rewrite.plans.map((change, index) => {
			const verified = verifiedRetirementPlan(stored[index]);
			if (
				verified.plan.scope.objectId !== objectId ||
				verified.plan.scope.author !== change.author ||
				issuanceRetirementPlanDigest(verified.bytes) !== change.beforeDigest
			)
				throw issuanceRetirementRefusal("issuance retirement plan before is stale");
			return verified.bytes;
		})
	);
}

/** Native commit's plan projection. Exact source/control CAS still belongs to the
 * adapter transaction; this function checks the original law and full image delta. */
export function issuanceRetirementCommitRows(
	control: DurableIssuanceRetirementControl,
	p: DurableIssuanceRetirementPreparation,
	rows: IssuanceRetirementRows
): IssuanceRetirementRows {
	const expected = issuanceRetirementPreparationWithPlanRewrite(control, p, rows);
	if (!canonicalValuesEqual(expected, p))
		throw issuanceRetirementRefusal("issuance retirement plan rewrite differs from original row law");
	return issuanceRetirementTargetRows(control, p, rows);
}

/** The one metadata transition that also changes plans is the prepared commit. */
export function issuanceRetirementTransitionRows(
	control: DurableIssuanceRetirementControl,
	next: DurableIssuanceRetirementControl,
	rows: IssuanceRetirementRows
): IssuanceRetirementRows {
	if (
		control.active === null ||
		next.active !== null ||
		next.completed === null ||
		!canonicalValuesEqual(control.active.preparation, next.completed)
	)
		return rows;
	return checkedIssuanceRetirementTargetRows(control, control.active.preparation, rows);
}

/**
 * Rule A: what a control transition does to the store's one plan-before side row, in the same
 * native transaction. Only the prepared commit changes it: the committed preparation's BEFORE
 * images replace the row (a control-2 digest rewrite), or the row is deleted (anything else), since
 * the superseded completed preparation can no longer be reconstructed.
 * @param control - The actual current control.
 * @param next - The proposed control.
 * @param rows - The complete native rows before the transition.
 * @returns undefined when the row stays, null to delete it, or the exact replacement bytes.
 */
export function issuanceRetirementTransitionPlanBefore(
	control: DurableIssuanceRetirementControl,
	next: DurableIssuanceRetirementControl,
	rows: IssuanceRetirementRows
): Uint8Array | null | undefined {
	if (
		control.active === null ||
		next.active !== null ||
		next.completed === null ||
		!canonicalValuesEqual(control.active.preparation, next.completed)
	)
		return undefined;
	return issuanceRetirementPlanBeforeRecord(control.objectId, control.active.preparation, rows);
}

/** Inverts only the exact committed target image, then repeats the forward row law.
 * Callers must also reauthenticate their source and durable coordinator commitment. */
export function reconstructIssuanceRetirementSourceRows(
	control: DurableIssuanceRetirementControl,
	p: DurableIssuanceRetirementPreparation,
	rows: IssuanceRetirementRows,
	planBefore: Uint8Array | null = null
): IssuanceRetirementRows {
	const rewrite = p.planRewrite;
	if (rewrite === undefined) return rows;
	if (issuanceRetirementImage(rows, control.objectId).imageDigest !== rewrite.targetImageDigest)
		throw issuanceRetirementRefusal("issuance retirement rewrite target changed");
	const plans = [...rows.plans];
	// Rule A: the digest form takes its BEFORE images from the store's side row.
	const changes =
		rewrite.kind === "v3-issuance-retirement-plan-rewrite-1"
			? rewrite.plans.map((change) => ({
					author: verifiedRetirementPlan(change.after).plan.scope.author,
					before: change.before,
					matches: (bytes: Uint8Array): boolean => issuanceRetirementBytesEqual(bytes, change.after),
				}))
			: openIssuanceRetirementPlanBefore(planBefore, control.objectId, p).map((before, index) => ({
					author: rewrite.plans[index].author,
					before,
					matches: (bytes: Uint8Array): boolean =>
						issuanceRetirementPlanDigest(bytes) === rewrite.plans[index].afterDigest,
				}));
	for (const change of changes) {
		const before = retirementPlanFromBytes(change.before);
		const index = plans.findIndex(
			(plan) => plan.scope.objectId === control.objectId && plan.scope.author === change.author
		);
		if (index < 0 || !change.matches(retirementPlanBytes(plans[index])))
			throw issuanceRetirementRefusal("issuance retirement rewrite plan changed");
		plans[index] = before;
	}
	const original = { ...rows, plans };
	if (issuanceRetirementImage(original, control.objectId).imageDigest !== rewrite.sourceImageDigest)
		throw issuanceRetirementRefusal("issuance retirement rewrite source changed");
	const target = issuanceRetirementCommitRows(control, p, original);
	if (issuanceRetirementImage(target, control.objectId).imageDigest !== rewrite.targetImageDigest)
		throw issuanceRetirementRefusal("issuance retirement rewrite projection changed");
	return original;
}
/**
 *
 * @param control - Actual native complete control.
 * @param p - Captured mechanical checkpoint.
 * @param rows - Complete bounded native issuance image.
 */
export function assertIssuanceRetirementPreparationRows(
	control: DurableIssuanceRetirementControl,
	p: DurableIssuanceRetirementPreparation,
	rows: IssuanceRetirementRows
): void {
	checkedIssuanceRetirementTargetRows(control, p, rows);
}

/** Return the exact target whose retained dependencies were checked below.
 * Native callers supply their detached row capture and invoke this separately
 * for the expected image and the fresh transaction image. Each call repeats
 * validation and accepts no previously computed or caller-supplied target. */
function checkedIssuanceRetirementTargetRows(
	control: DurableIssuanceRetirementControl,
	p: DurableIssuanceRetirementPreparation,
	rows: IssuanceRetirementRows
): IssuanceRetirementRows {
	if (rows.lineages.some((l) => l.pendingUnsigned !== undefined))
		throw issuanceRetirementRefusal("issuance entered or reserved unsigned intent is unresolved");
	const closed = closeIssuanceRetirementProtectedRecords({
		control,
		rows,
		throughEpoch: p.throughEpoch,
		...(p.floorEpoch === undefined ? {} : { floorEpoch: p.floorEpoch }),
		protectedRecords: p.protectedRecords,
	});
	if (!canonicalValuesEqual(closed, p.protectedRecords))
		throw issuanceRetirementRefusal("issuance retirement protected records are not dependency closed");
	for (const h of p.protectedRecords) {
		const r = rows.issued.find(
			(r) =>
				r.author === h.author && r.authorSequence === h.authorSequence && issuanceRetirementHex(r.digest) === h.digest
		);
		const epoch = r && decodeDurableIssuancePreimage(r.canonicalPreimageBytes, r, r.authorSequence)?.epoch;
		if (
			epoch === undefined ||
			epoch > issuanceRetirementFloor(p) ||
			(control.completed &&
				epoch <= issuanceRetirementFloor(control.completed) &&
				!control.completed.protectedRecords.some((old) => key(old) === key(h)))
		)
			throw issuanceRetirementRefusal("issuance retirement hole is absent or permanently retired");
	}
	const proposed = { ...control, active: { sequence: control.sequence + 1, preparation: p } };
	for (const r of rows.issued) {
		const allowed = issuanceRetirementAllows(proposed, r, r.authorSequence, r.canonicalPreimageBytes, r.digest);
		const out = rows.outbox.find(
			(o) => o.author === r.author && o.authorSequence === r.authorSequence
		) as IssuanceRetirementRows["outbox"][number];
		// Signed local-author expiry terminates the exact pending source without
		// publication. Store-level exclusivity keeps it from ever publishing.
		if (!allowed && out.publishState === "pending" && !issuanceRowHasAuthenticatedRelease(rows, r))
			throw issuanceRetirementRefusal("issuance retirement pending publication is unprotected");
	}
	const target = issuanceRetirementCommitRows(control, p, rows);
	for (const plan of target.plans) {
		// A custody entry may describe an already retired physical source and
		// replacement. The native image still checks its exact digest/pair; it does
		// not revive either row or make it a protected dependency.
		const custody = (e: SettlementPlan["entries"][number]): boolean =>
			retirementEntryIsCustody(e) && !retirementEntryIsRetained(control, p, plan, e, rows);
		const refs = plan.entries
			.filter((e) => e.disposition !== "inherited" && e.sourceObjectId === undefined && !custody(e))
			.map((e) => e.sourceSequence);
		if (plan.fenceSequence !== null) refs.push(plan.fenceSequence);
		for (const e of plan.entries) {
			if (custody(e)) continue;
			if (e.replacementSequence !== null) refs.push(e.replacementSequence);
			for (const chunk of e.replacementProgress?.chunks ?? []) refs.push(chunk.replacementSequence);
		}
		for (const seq of refs) {
			const r = rows.issued.find((r) => r.author === plan.scope.author && r.authorSequence === seq);
			if (!r || !issuanceRetirementAllows(proposed, r, seq, r.canonicalPreimageBytes, r.digest))
				throw issuanceRetirementRefusal("issuance retirement retained plan dependency is unprotected");
		}
		assertIssuancePendingInheritanceTargetsAllowed(proposed, plan, rows);
	}
	return target;
}

/**
 * Keeps locally issued target records while inherited completion is still pending.
 * Received records live in the authenticated journal, not a fabricated issuance row.
 * @param control - Actual local retirement control.
 * @param plan - Captured retained plan.
 * @param rows - Complete bounded local issuance image.
 */
function assertIssuancePendingInheritanceTargetsAllowed(
	control: DurableIssuanceRetirementControl | null,
	plan: SettlementPlan,
	rows: IssuanceRetirementRows
): void {
	if (plan.fenceSequence !== null) return;
	for (const entry of plan.entries) {
		const target = entry.inheritance;
		if (target === undefined) continue;
		const row = rows.issued.find(
			(r) =>
				r.objectId === target.targetObjectId &&
				r.author === target.targetAuthor &&
				r.authorSequence === target.targetAuthorSequence
		);
		if (
			row !== undefined &&
			(!issuanceRetirementBytesEqual(row.digest, target.targetVertexDigest) ||
				!issuanceRetirementAllows(control, row, row.authorSequence, row.canonicalPreimageBytes, row.digest))
		)
			throw issuanceRetirementRefusal("issuance inherited target dependency is unprotected");
	}
}
/**
 *
 * @param control - Actual native complete control.
 * @param plan - Original captured settlement plan.
 * @param rows - Complete bounded native issuance image.
 */
export function assertIssuanceRetirementPlanAllowed(
	control: DurableIssuanceRetirementControl | null,
	plan: SettlementPlan,
	rows: IssuanceRetirementRows
): void {
	if (rows.lineages.some((l) => l.author === plan.scope.author && l.pendingUnsigned !== undefined))
		throw issuanceRetirementRefusal("settlement context has unresolved unsigned intent");
	assertIssuancePendingInheritanceTargetsAllowed(control, plan, rows);
	if (!control || (!control.active && !control.completed)) return;
	const prior = rows.plans.find(
		(value) => value.scope.objectId === plan.scope.objectId && value.scope.author === plan.scope.author
	);
	const unchangedCustody = (entry: SettlementPlan["entries"][number]): boolean => {
		if (!retirementEntryIsCustody(entry)) return false;
		const previous = prior?.entries.find((value) => settlementEntriesShareRow(value, entry));
		if (previous === undefined || !canonicalValuesEqual(previous, entry)) return false;
		const source = retirementLocalSource(plan, entry, rows);
		if (source === undefined) {
			const lineage = rows.lineages.find((value) => value.author === plan.scope.author);
			if (
				lineage === undefined ||
				!durableIssuanceAddressIsPruned(lineage.prunedThroughAuthorSequence, entry.sourceSequence)
			)
				return false;
		} else if (
			!rows.outbox.some(
				(value) =>
					value.author === plan.scope.author &&
					value.authorSequence === entry.sourceSequence &&
					issuanceRetirementBytesEqual(value.digest, entry.sourceDigest)
			)
		)
			return false;
		return [entry.sourceContextDigest, entry.sourceResolutionDigest].every((digest) => {
			if (digest === undefined) return true;
			const before = prior?.sourceContexts?.find((context) => issuanceRetirementBytesEqual(context.digest, digest));
			const after = plan.sourceContexts?.find((context) => issuanceRetirementBytesEqual(context.digest, digest));
			return (
				before !== undefined &&
				after !== undefined &&
				issuanceRetirementBytesEqual(before.exactCanonicalContextBytes, after.exactCanonicalContextBytes)
			);
		});
	};
	// Preserve an exact already-owned custody entry (a terminal proof or a completed
	// replacement) across unrelated plan/fence progress. This neither admits a new
	// reference to retired work nor permits mutation of the source, completion, or
	// their original context bytes.
	const refs = plan.entries
		.filter((e) => e.disposition !== "inherited" && e.sourceObjectId === undefined && !unchangedCustody(e))
		.map((e) => e.sourceSequence);
	if (plan.fenceSequence !== null) refs.push(plan.fenceSequence);
	for (const e of plan.entries) {
		if (unchangedCustody(e)) continue;
		if (e.replacementSequence !== null) refs.push(e.replacementSequence);
		for (const c of e.replacementProgress?.chunks ?? []) refs.push(c.replacementSequence);
	}
	for (const seq of refs) {
		const row = rows.issued.find((r) => r.author === plan.scope.author && r.authorSequence === seq);
		if (!row || !issuanceRetirementAllows(control, row, seq, row.canonicalPreimageBytes, row.digest))
			throw issuanceRetirementRefusal("settlement plan references retired or absent issued work");
	}
}

/**
 * Refuses deletion of pending inherited target records across all local authors.
 * A successfully authenticated fence ends this temporary issuance dependency;
 * later journal/snapshot protection remains owned by the shared recovery closure.
 * @param plans - Complete bounded native plans for this object.
 * @param scope - Exact local pruning scope.
 * @param from - First selected ordinal.
 * @param through - Last selected ordinal.
 */
export function assertIssuanceInheritedTargetPruningAllowed(
	plans: readonly SettlementPlan[],
	scope: DurableIssueScope,
	from: number,
	through: number
): void {
	for (const plan of plans) {
		if (plan.fenceSequence !== null) continue;
		if (
			plan.entries.some(
				({ inheritance }) =>
					inheritance !== undefined &&
					inheritance.targetObjectId === scope.objectId &&
					inheritance.targetAuthor === scope.author &&
					inheritance.targetAuthorSequence >= from &&
					inheritance.targetAuthorSequence <= through
			)
		)
			throw issuanceRetirementRefusal("issuance inherited target dependency remains pending");
	}
}
/**
 *
 * @param control - Actual native complete control.
 * @param scope - Original issuance scope.
 * @param from - First inclusive original pruning ordinal.
 * @param through - Last inclusive original pruning ordinal.
 */
export function assertIssuanceRetirementPruningAllowed(
	control: DurableIssuanceRetirementControl | null,
	scope: DurableIssueScope,
	from: number,
	through: number
): void {
	for (const p of [control?.completed, control?.active?.preparation])
		if (
			p?.protectedRecords.some(
				(h) => h.author === scope.author && h.authorSequence >= from && h.authorSequence <= through
			)
		)
			throw issuanceRetirementRefusal("issuance pruning would erase a protected retirement hole");
}
/**
 *
 * @param control - Actual native complete control.
 * @param image - Bounded native image commitment.
 * @param compare - Adapter-owned native CAS and joined readback.
 * @returns The detached owner result or a typed refusal.
 */
export function createIssuanceRetirementControlRead(
	control: DurableIssuanceRetirementControl,
	image: DurableIssuanceRetirementImage,
	compare: (
		next: DurableIssuanceRetirementControl,
		p?: DurableIssuanceRetirementPreparation
	) => Promise<DurableIssuanceRetirementControl>
): DurableIssuanceRetirementControlRead {
	let used = false;
	let pending: Promise<DurableIssuanceRetirementControl> | undefined;
	const attempt = (
		next: DurableIssuanceRetirementControl,
		p?: DurableIssuanceRetirementPreparation
	): Promise<DurableIssuanceRetirementControl> => {
		if (used) return Promise.reject(issuanceRetirementRefusal("issuance retirement view released"));
		used = true;
		pending = Promise.resolve().then(() => compare(next, p));
		return pending;
	};
	const domainDigest = issuanceRetirementHex(
		hashDomain("ts-drp/issuance-retirement-domain/v1", encodeCanonical({ control, image }))
	);
	return Object.freeze({
		control,
		image,
		domainDigest,
		async prepareFence(input: DurableIssuanceRetirementPreparation) {
			const p = captureIssuanceRetirementPreparation(input);
			if (
				control.active ||
				(control.completed && !advanceAllowed(control.completed, p)) ||
				control.sequence === Number.MAX_SAFE_INTEGER
			)
				throw issuanceRetirementRefusal("issuance retirement transition refused");
			return attempt(
				captureIssuanceRetirementControl({
					...advanceIssuanceRetirementControl(control),
					sequence: control.sequence + 1,
					active: { sequence: control.sequence + 1, preparation: p },
				}),
				p
			);
		},
		async abortPrepared() {
			if (!control.active) throw issuanceRetirementRefusal("issuance retirement no prepared checkpoint");
			return attempt(captureIssuanceRetirementControl({ ...advanceIssuanceRetirementControl(control), active: null }));
		},
		async commitPrepared() {
			if (!control.active) throw issuanceRetirementRefusal("issuance retirement no prepared checkpoint");
			return attempt(
				captureIssuanceRetirementControl({
					...advanceIssuanceRetirementControl(control),
					active: null,
					completed: control.active.preparation,
				})
			);
		},
		async release() {
			used = true;
			await pending?.then(
				() => undefined,
				() => undefined
			);
		},
	});
}

type SettlementPruningEntry = Readonly<{
	readonly disposition: SettlementPlan["entries"][number]["disposition"];
	readonly inheritance?: SettlementPlan["entries"][number]["inheritance"];
	readonly replacementSequence: number | null;
	readonly sourceContextDigest?: Uint8Array;
	readonly sourceResolutionDigest?: Uint8Array;
	readonly sourceResolutionKind?: "frontier" | "replacement";
	readonly sourceResolutionScope?: "replaced-source";
}>;

/**
 * Structural shape of a terminal source whose exact resolution bytes are retained:
 * a signed completion (`committed`) or a signed local-author expiry (`expire`).
 * Authentication belongs to the native census and reopen verifiers, not this test.
 * @param entry - One plan entry.
 * @returns Whether the entry carries a retained terminal resolution.
 */
export function settlementEntryHasAuthenticatedTerminalResolution(entry: SettlementPruningEntry): boolean {
	return (
		(entry.disposition === "committed" || entry.disposition === "expire") &&
		entry.replacementSequence === null &&
		entry.sourceContextDigest !== undefined &&
		entry.sourceResolutionDigest !== undefined
	);
}

/**
 * Structural shape of signed local-author expiry (abandonment) for one exact source.
 * @param entry - One plan entry.
 * @returns Whether the entry is an `expire` carrying a retained resolution.
 */
export function settlementEntryIsAuthenticatedExpiry(entry: SettlementPruningEntry): boolean {
	return entry.disposition === "expire" && settlementEntryHasAuthenticatedTerminalResolution(entry);
}

/**
 * Whether a pending (never acknowledged) source may leave protection: its plan entry carries the author's
 * signed expiry, or a replaced-source resolution (its replacement carries the move; the source's epoch is
 * closed, so no plane admits it). Structural; the native census and reopen verifiers authenticate both.
 */
function issuanceRowHasAuthenticatedRelease(rows: IssuanceRetirementRows, row: RetirementIssuedRow): boolean {
	const plan = rows.plans.find((value) => value.scope.objectId === row.objectId && value.scope.author === row.author);
	return (
		plan?.entries.some(
			(entry) =>
				settlementEntryNamesOwnRow(entry, row.authorSequence) &&
				issuanceRetirementBytesEqual(entry.sourceDigest, row.digest) &&
				(settlementEntryIsAuthenticatedExpiry(entry) || settlementEntryHasReplacedSourceResolution(entry))
		) === true
	);
}

/**
 * Signed local-author expiry and publication are mutually exclusive for one source (a frontier
 * resolution excepted).
 * Plan writes pass the scope's outbox rows; publication passes its proposed row.
 * @param plan - The plan that will be (or is) durable for this scope.
 * @param rows - Outbox rows of the same scope, with their resulting publish state.
 */
export function assertSettlementExpiryPublicationExclusive(
	plan: Pick<SettlementPlan, "entries"> | null | undefined,
	rows: readonly Readonly<{ authorSequence: number; publishState: "pending" | "published" }>[]
): void {
	for (const entry of plan?.entries ?? []) {
		// A frontier resolution may follow publication: the creator's signed frontier proved the source
		// committed or never admitted in its closed epoch, where a republication can admit nothing.
		if (
			entry.sourceObjectId !== undefined ||
			!settlementEntryIsAuthenticatedExpiry(entry) ||
			entry.sourceResolutionKind === "frontier"
		)
			continue;
		if (rows.some((row) => row.authorSequence === entry.sourceSequence && row.publishState === "published"))
			throw issuanceRetirementRefusal("settlement source expiry and publication are exclusive");
	}
}

/**
 * Structural shape of a replaced-source frontier resolution: a completed single replacement
 * (`rebase`/`transform` with its replacement) whose source the author's signed receipt resolves on
 * the creator's signed frontier. Authentication belongs to the native census and reopen verifiers.
 * @param entry - One plan entry.
 * @returns Whether the entry carries a replaced-source resolution.
 */
export function settlementEntryHasReplacedSourceResolution(entry: SettlementPruningEntry): boolean {
	return (
		(entry.disposition === "rebase" || entry.disposition === "transform") &&
		entry.replacementSequence !== null &&
		entry.sourceResolutionDigest !== undefined &&
		(entry.sourceResolutionKind === "frontier" || entry.sourceResolutionKind === "replacement") &&
		entry.sourceResolutionScope === "replaced-source"
	);
}

/**
 * Per-entry retirement clause: whether one entry lets its own source go (retirementEntryIsRetained).
 * The plan's current fence settles every entry; without one, a terminal resolution or a replaced-source
 * resolution does. Prefix reclamation stays whole-plan (settlementPlanPermitsAuthenticatedPruning).
 * @param fenceSequence - The plan's current fence, if any.
 * @param entry - One plan entry.
 * @returns Whether the entry permits its source's release.
 */
export function settlementEntryPermitsSourceRelease(
	fenceSequence: number | null,
	entry: SettlementPruningEntry
): boolean {
	return (
		settlementPlanPermitsAuthenticatedPruning({ fenceSequence, entries: [entry] }) ||
		settlementEntryHasReplacedSourceResolution(entry)
	);
}

/**
 * Tests whether one durable settlement plan permits authenticated prefix reclamation.
 * @param plan - The transactionally observed plan, or no durable plan.
 * @returns Whether every source and mandatory fence have retained completion links.
 * A fully removed author has no Writer grant and therefore never issues a FENCE;
 * its plan permits pruning only when every entry is a retained terminal resolution.
 * This is a structural predicate: the shared migration owner must authenticate
 * inherited target references and protect their cross-object dependencies.
 */
export function settlementPlanPermitsAuthenticatedPruning(
	plan: Readonly<{
		readonly entries: readonly SettlementPruningEntry[];
		readonly fenceSequence: number | null;
	}> | null
): boolean {
	return (
		plan !== null &&
		(plan.fenceSequence !== null ||
			(plan.entries.length > 0 && plan.entries.every(settlementEntryHasAuthenticatedTerminalResolution))) &&
		plan.entries.every(
			(entry) =>
				entry.disposition === "expire" ||
				entry.disposition === "committed" ||
				(entry.disposition === "inherited" && entry.inheritance !== undefined && entry.replacementSequence === null) ||
				(entry.disposition !== "manual-review" &&
					entry.disposition !== "inherited" &&
					entry.replacementSequence !== null)
		)
	);
}

/**
 * Compares two lineage CAS values.
 * @param left - First lineage value.
 * @param right - Second lineage value.
 * @returns Whether both lineage fields are equal.
 */
export function durableIssuanceLineagesEqual(left: DurableLineage, right: DurableLineage): boolean {
	return left.exhausted === right.exhausted && left.next === right.next;
}

/**
 * Tests whether a lineage has consumed an ordinal.
 * @param lineage - Observed durable lineage.
 * @param authorSequence - Ordinal to classify.
 * @returns Whether the lineage has consumed the ordinal.
 */
export function durableIssuanceLineageConsumed(lineage: DurableLineage, authorSequence: number): boolean {
	return lineage.next > authorSequence || (lineage.exhausted && lineage.next === authorSequence);
}

/**
 * Tests the explicit inclusive pruning-watermark relation.
 * @param watermark - Inclusive watermark or no pruning state.
 * @param authorSequence - Ordinal to classify.
 * @returns Whether the ordinal is at or below a real watermark.
 */
export function durableIssuanceAddressIsPruned(watermark: number | null, authorSequence: number): boolean {
	return watermark !== null && authorSequence <= watermark;
}

/**
 * Decodes only the closed v3 vertex fields needed by the issuance owner.
 * @param canonicalPreimageBytes - Canonical preimage bytes to decode.
 * @param scope - Expected issuance scope.
 * @param authorSequence - Expected issuance ordinal.
 * @returns The validated epoch or `undefined` for any mismatch.
 */
export function decodeDurableIssuancePreimage(
	canonicalPreimageBytes: Uint8Array,
	scope: DurableIssueScope,
	authorSequence: number
): Readonly<{ readonly epoch: number }> | undefined {
	try {
		const header = durablePreimageHeader(canonicalPreimageBytes);
		if (
			header.kind === "drp-vertex" &&
			header.protocolMajor === 3 &&
			isValidDurableAuthorSequence(header.epoch) &&
			header.authorSequence === authorSequence &&
			header.author === scope.author &&
			header.objectId === scope.objectId
		) {
			return Object.freeze({ epoch: header.epoch });
		}
		return undefined;
	} catch {
		return undefined;
	}
}
