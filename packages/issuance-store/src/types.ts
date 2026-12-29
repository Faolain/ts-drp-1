export const DURABLE_ISSUANCE_ERROR_CODES = Object.freeze([
	"ISSUANCE_INVALID_ARGUMENT",
	"ISSUANCE_EXHAUSTED",
	"ISSUANCE_COMMIT_INVALID",
	"ISSUANCE_RETRY_REQUIRED",
	"ISSUANCE_STORE_CLOSED",
	"ISSUANCE_UNSUPPORTED_SCHEMA",
	"ISSUANCE_DURABILITY_UNAVAILABLE",
	"ISSUANCE_SUBSTRATE_FAILURE",
	"ISSUANCE_RECOVERY_CORRUPT",
	"ISSUANCE_RECORD_PRUNED",
	"ISSUANCE_OUTCOME_UNKNOWN",
] as const);

export const DURABLE_ISSUANCE_RETRY_CLASSES = Object.freeze(["transient", "resource-exhausted", "permanent"] as const);

export const DEFAULT_DURABLE_ISSUANCE_PAGE_LIMIT = 64;
export const MAXIMUM_DURABLE_ISSUANCE_PAGE_LIMIT = 128;
export const MAXIMUM_DURABLE_ISSUANCE_SCOPE_UTF16_UNITS = 1024;

export type DurableIssuanceErrorCode = (typeof DURABLE_ISSUANCE_ERROR_CODES)[number];
export type DurableIssuanceRetryClass = (typeof DURABLE_ISSUANCE_RETRY_CLASSES)[number];
export type DurableIssuancePublishState = "pending" | "published";

export interface DurableIssueScope {
	readonly author: string;
	readonly objectId: string;
}

export interface DurableSignedEnvelope {
	readonly canonicalPreimageBytes: Uint8Array;
	readonly digest: Uint8Array;
	readonly signature: Uint8Array;
}

export interface DurableIssuedRecord {
	readonly authorSequence: number;
	readonly envelope: DurableSignedEnvelope;
	readonly scope: DurableIssueScope;
}

export interface DurableIssuanceOutboxEntry {
	readonly authorSequence: number;
	readonly envelope: DurableSignedEnvelope;
	readonly scope: DurableIssueScope;
}

export type SettlementDisposition = "expire" | "rebase" | "transform" | "manual-review" | "inherited" | "committed";

export const SETTLEMENT_REPLACEMENT_MAX_INTENTS = 16;
export const SETTLEMENT_REPLACEMENT_DIGEST_LIMITS = Object.freeze({
	maxBytes: 1_048_640,
	maxDepth: 9,
	maxItems: 1_024,
});

export interface SettlementReplacementChunk {
	readonly replacementSequence: number;
	readonly throughIntent: number;
	readonly lastLogicalTime: number;
}

export interface SettlementReplacementProgress {
	readonly version: 1;
	readonly intentCount: number;
	readonly intentDigest: Uint8Array;
	readonly chunks: readonly SettlementReplacementChunk[];
}

/** Exact retained reference; authentication belongs to the shared migration owner. */
export interface SettlementInheritance {
	readonly sourceObjectId: string;
	readonly targetObjectId: string;
	readonly targetAuthor: string;
	readonly targetAuthorSequence: number;
	readonly targetVertexDigest: Uint8Array;
}

export interface SettlementTransformRefusal {
	readonly version: 1;
	readonly kind: "admission-refused";
	readonly proposedIntentDigest: Uint8Array;
	readonly reason: "capacity" | "identity-conflict" | "encoding";
}

export interface SettlementPlanEntry {
	/** Original external native source; shared held migration custody authenticates it. */
	readonly sourceObjectId?: string;
	/** Mechanical reference to exact historical authentication bytes; the node re-verifies their authority. */
	readonly sourceContextDigest?: Uint8Array;
	/** Exact retained resolution evidence; only the original Node proof owner authenticates it. */
	readonly sourceResolutionDigest?: Uint8Array;
	/**
	 * "frontier": the resolution was decided on the creator's signed settlement frontier, which proves
	 * the source committed or never admitted in its closed epoch (an `expire` with the author's signed
	 * receipt). Unlike a local-author abandonment it may follow publication. Absent: the original
	 * resolution kinds. Older readers refuse the field (closed record).
	 * "replacement" (only with sourceResolutionScope "replaced-source"): the replaced source is released
	 * because its replacement is committed: the resolution names the replacement's own completion proof
	 * (the creator-signed Cut membership already stored on the replacement's `committed` entry). No new
	 * signature; Node proves the replacement link from signed content on every install.
	 */
	readonly sourceResolutionKind?: "frontier" | "replacement";
	/**
	 * "replaced-source": the frontier resolution sits on a completed replacement entry (`rebase` or
	 * `transform`, its replacement issued), not on an expiry: the author's signed receipt that the
	 * creator's signed frontier proves the replaced source settled (the frontier passed it, or it is
	 * displaced, fence-guarded and past the settlement window). The move stays with the replacement; the
	 * receipt only lets retirement stop protecting the source without the plan's current fence. It
	 * arrives once, after the replacement, and never changes. Older readers refuse the field (closed
	 * record): a downgrade after a release fails closed on first open.
	 */
	readonly sourceResolutionScope?: "replaced-source";
	readonly sourceSequence: number;
	readonly sourceDigest: Uint8Array;
	readonly disposition: SettlementDisposition;
	readonly replacementSequence: number | null;
	readonly replacementProgress?: SettlementReplacementProgress;
	readonly inheritance?: SettlementInheritance;
	readonly transformRefusal?: SettlementTransformRefusal;
	/**
	 * Refused replay (fix/refused-replay-settlement): the drain's replay of this displaced source was
	 * refused by the Writer's own admission before signing, so its intents from `fromIntent` on were
	 * given back to the application (hand-back records with `reason`) in the same plan write, and the
	 * source settled `expire`. Written once with that change, never altered or cleared while the entry
	 * exists; a terminal chain end (never replaced, never re-offered). Older readers refuse the field
	 * (closed record).
	 *
	 * Reason "superseded" (decision row 120): the drain declined the source instead of replacing it,
	 * because a newer own move of the same displacement identity (a later origin) supersedes every move
	 * it carries. Nothing is given back for it (no record): the decline is the move's settlement, as an
	 * application's declineHandBack is for a given-back move. Older readers refuse the value (closed
	 * enumeration), so a downgrade after such a write fails closed on first open (G16).
	 */
	readonly handedBack?: Readonly<{ readonly fromIntent: number; readonly reason: SettlementEntryHandBackReason }>;
}

/** Shared exact bytes, retained for as long as any settlement source refers to them. */
export interface SettlementSourceContext {
	readonly digest: Uint8Array;
	readonly exactCanonicalContextBytes: Uint8Array;
}

/**
 * Bounds on a plan's hand-back records (all records, consumed or not): an unconsumed record is an
 * application move held for the application, so their number and bytes are capped. A move whose
 * records do not fit is not given back yet: the writer keeps it live (it is not expired) until records
 * are free, and refuses new local moves while its backlog fills the record bound (V3RoomLocalBacklogFull).
 * The byte bound leaves every record 1 KiB: a bound the moves fill before the records (it was 16 KiB, 42
 * rich-text edits) keeps moves alive past the settlement window although the backlog bound admitted them.
 * `maxRecords` also bounds the plan's `reissueOrigins` entries (a separate bound: an entry never takes a
 * record slot).
 */
export const SETTLEMENT_HAND_BACK_LIMITS = Object.freeze({
	maxRecords: 64,
	maxOperationBytes: 65_536,
});

/** One hand-back record's key: its source row and the intent within it. */
export interface SettlementHandBackKey {
	readonly sourceSequence: number;
	readonly intent: number;
}

/**
 * One operation the settlement window (or the creator's signed frontier) gave back to the application:
 * the exact canonical operation of intent `intent` of the resolved own row `sourceSequence`. Written in
 * the same plan write as that resolution, so it outlives the row's retirement; consumed by the issuance
 * transaction of the row that offers the move again (plan effect `hand-back`), which sets
 * `reissueSequence`. Plan writes never drop or alter an unconsumed record. Older readers refuse the
 * field (closed record).
 */
/**
 * Why a move was given back by a refused replay (absent: the settlement window or the creator's
 * frontier gave it back). The author's own local annotation for the application; it carries no
 * safety weight (the entry's handedBack is the durable fact).
 */
export type SettlementHandBackReason = "application-state-limit" | "admission-rejected" | "transient-exhausted";

/**
 * Why an entry's source settled `expire` with `handedBack` (SettlementPlanEntry.handedBack): a refused
 * replay's reason (its records carry the same one), or "superseded" (decision row 120): the drain declined
 * the source because a newer own move of its identity supersedes every move it carries. A record never
 * carries "superseded" (a declined move has no record).
 */
export type SettlementEntryHandBackReason = SettlementHandBackReason | "superseded";

export interface SettlementHandBack {
	readonly reason?: SettlementHandBackReason;
	readonly sourceSequence: number;
	readonly sourceDigest: Uint8Array;
	readonly sourceEpoch: number;
	readonly intent: number;
	readonly exactCanonicalOperationBytes: Uint8Array;
	readonly reissueSequence: number | null;
	/**
	 * The move's origin: the author sequence of the row the author signed when it asked for the move
	 * (replacements and reissues keep it). Present only when it differs from `sourceSequence` (always
	 * smaller); absent means the origin is the source, exactly the record written before this field.
	 * Records are ordered by (originSequence ?? sourceSequence, intent): the author's order. Older readers
	 * refuse the field at open (closed record), before any write, like memberFrontier and
	 * completedSourceCustody.
	 */
	readonly originSequence?: number;
}

/**
 * One reissued row's move origin (SettlementPlan.reissueOrigins): the row `reissueSequence` offered a
 * given-back move again, and `originSequence` (always smaller) is where the author asked for that move.
 */
export interface SettlementReissueOrigin {
	readonly reissueSequence: number;
	readonly originSequence: number;
}

/**
 * Bounds on a plan's source-authority records. A record holds one source epoch's authority while the
 * plan still owes a replacement of a row of that epoch: exactly that epoch's creator source context
 * (its signed anchor, the creator's signature, latched ACL and parameters; the bytes creator custody
 * captures). At most the settlement window's replaceable source epochs below the plane are owed at
 * once: the plane's displaced epoch (written with its entries, durable before the next install's head
 * swap) and the two older epochs rule R may defer into (V3_SETTLEMENT_OWN_WINDOW_EPOCHS - 1 = 3). One
 * record's bytes: an anchor (8,192), its signature, a settlement-profile latched ACL (65,536) and the
 * registered parameters, with canonical overhead (under 81,920).
 */
export const SETTLEMENT_SOURCE_AUTHORITY_LIMITS = Object.freeze({
	maxRecords: 3,
	maxBytes: 81_920,
});

/**
 * The source authority of one source epoch, kept while the plan owes a replacement of a row of that
 * epoch: `sources` lists exactly those owed rows (unreplaced rebase/transform entries), ascending and
 * non-empty. Written in the same plan write that adds the epoch's owed entries; it loses a source in
 * the same write (or issue effect) that replaces or gives back that row, and leaves with the last one.
 * Its bytes never change while it is present. The store checks shape only (digest, bounds, that every
 * source is owed); Node authenticates the bytes on every open (G5). A source with a record is not
 * retained work: it is no source context and no entry refers to it. Older readers refuse the field
 * (closed record).
 */
export interface SettlementSourceAuthority {
	readonly sourceEpoch: number;
	readonly sources: readonly number[];
	readonly digest: Uint8Array;
	readonly exactCanonicalAuthorityBytes: Uint8Array;
}

export interface SettlementPlan {
	readonly scope: DurableIssueScope;
	readonly revision: number;
	readonly fenceSequence: number | null;
	readonly entries: readonly SettlementPlanEntry[];
	readonly sourceContexts?: readonly SettlementSourceContext[];
	/** Sorted by (originSequence ?? sourceSequence, intent); absent when empty. */
	readonly handBacks?: readonly SettlementHandBack[];
	/**
	 * The origin of each reissued row's move, sorted by reissueSequence without duplicates, at most
	 * SETTLEMENT_HAND_BACK_LIMITS.maxRecords; absent when empty. Added only by the hand-back plan effect,
	 * in the reissued row's own issuance transaction (atomic with the record's consumption); dropped only
	 * by the plan write that sees the move settled (the chain's last carrier admitted on the creator's
	 * signed frontier, or expired, whose new record takes this origin), never by a replacement; never
	 * altered. Older readers refuse the field at open (closed record), before any write, like
	 * memberFrontier and completedSourceCustody.
	 */
	readonly reissueOrigins?: readonly SettlementReissueOrigin[];
	/**
	 * The author's last-member frontier: the creator-signed settlement statement the author held at its
	 * last install as a member (verbatim signed bytes; Node opens and re-verifies them on every open).
	 * Written once, at the close that removes the author; never changed or cleared. Its digest uses the
	 * source-context domain. Older readers refuse the field (closed record).
	 */
	readonly memberFrontier?: SettlementSourceContext;
	/**
	 * Present (true) once a close of a still-authorized author took custody of a completed replacement
	 * entry's source (its displaced-plane context on a `rebase`/`transform` entry whose replacement was
	 * not committed in that close: the replacement may be lost too). Readers before that custody rule
	 * cannot authenticate such a source and refuse the field (closed record) at open, before any write.
	 * Written once; never changed or cleared.
	 */
	readonly completedSourceCustody?: true;
	/** Source authorities of epochs with owed replacements, ascending by epoch; absent when none. */
	readonly sourceAuthorities?: readonly SettlementSourceAuthority[];
}

/** Byte ceiling of a plan's last-member frontier record (anchor, settlement record, Cut, commit QC). */
export const SETTLEMENT_MEMBER_FRONTIER_MAX_BYTES = 131_072;

export interface DurableIssueCommit {
	readonly authorSequence: number;
	readonly envelope: DurableSignedEnvelope;
	readonly issuedRecord: DurableIssuedRecord;
	readonly outboxEntry: DurableIssuanceOutboxEntry;
	readonly planEffect?:
		| Readonly<{ readonly kind: "fence" }>
		| Readonly<{
				readonly kind: "replacement";
				readonly sourceSequence: number;
				/**
				 * The replaced row's room when it is a row of the migration's source room: exactly the entry's
				 * sourceObjectId (decision row 119: a plan keys entries by room and sequence). Absent for a row of
				 * the plan's own object, as in every effect written before the field. Older readers refuse it
				 * (closed record).
				 */
				readonly sourceObjectId?: string;
		  }>
		| Readonly<{
				readonly fromIntent: number;
				readonly intentDigest: Uint8Array;
				readonly kind: "replacement";
				readonly sourceSequence: number;
				/** As on the single replacement effect (decision row 119). */
				readonly sourceObjectId?: string;
				readonly throughIntent: number;
		  }>
		| Readonly<{
				readonly intent: number;
				readonly kind: "hand-back";
				readonly sourceSequence: number;
				/**
				 * The consumed record's move origin (its originSequence ?? sourceSequence); the effect adds the
				 * reissueOrigins entry {this row, originSequence}. Absent in effects written before the field:
				 * the origin is then the record's.
				 */
				readonly originSequence?: number;
		  }>;
}

export interface DurableIssueSignContext {
	readonly planEffect?: NonNullable<DurableIssueCommit["planEffect"]>;
	/** Mechanical currency from the same bounded capture; not quote authority. */
	readonly expectedIssuanceImageDigest?: string;
	readonly expectedIssuanceControlBytes?: Uint8Array | null;
	/**
	 * A settlement-profile Writer's own new move: admit it only if the store could still hold one
	 * settlement replacement (issued + outbox rows, plan entry, dependency slack) for every own row
	 * of this move's epoch, this one included, plus the next settlement's fence pair and plan row.
	 * The creator closes the epoch without any of them it did not accept, and the Writer must then
	 * replace each one at its successor's install; a move that would leave no room for that is
	 * refused here, typed, instead of deadlocking the install. Settlement work (fence, replacement)
	 * never carries it.
	 */
	readonly settlementReplacementReserve?: Readonly<{ readonly maxDependencies: number }>;
}

export type DurableUnsignedVertexSignAdmission = (
	exactCanonicalUnsignedVertexBytes: Uint8Array,
	sign: () => Promise<Uint8Array>,
	/** Existing settlement effect, captured before crypto by the original issuer. */
	context?: DurableIssueSignContext
) => Promise<Uint8Array>;
export type DurableBuildAndSign = (
	authorSequence: number,
	nativeSignAdmission?: DurableUnsignedVertexSignAdmission
) => Promise<DurableIssueCommit>;
export type DurableTransactIssue = (
	scope: DurableIssueScope,
	buildAndSign: DurableBuildAndSign
) => Promise<DurableIssueCommit>;

/**
 * Most commits one batched issuance transaction carries (transactIssueBatch). A settlement drain
 * chunk (V3_SETTLEMENT_DRAIN_TURN_ROWS) plus its fence fits.
 */
export const MAXIMUM_DURABLE_ISSUE_BATCH_COMMITS = 16;

export type DurableIssuePlanEffect = NonNullable<DurableIssueCommit["planEffect"]>;

/** One unsigned vertex of a batch, at the batch's next consecutive author sequence. */
export interface DurableUnsignedBatchIntent {
	readonly exactCanonicalUnsignedVertexBytes: Uint8Array;
	readonly planEffect?: DurableIssuePlanEffect;
}

/** Mechanical issuance currency the batch's intents were derived under (same as DurableIssueSignContext). */
export interface DurableIssueBatchSignContext {
	readonly expectedIssuanceImageDigest?: string;
	readonly expectedIssuanceControlBytes?: Uint8Array | null;
}

/**
 * The store's one crypto admission for a whole batch: it makes ONE durable entered marker that binds
 * every intent's exact bytes (and plan effect) to its consecutive author sequence, and only then calls
 * `sign(index)` for each intent, in order. Returns the signatures in intent order. One-use.
 *
 * `proceed(index)`, when given, is asked before each signature after the first; false stops the batch
 * there: only the signatures made are returned, and the builder returns the commits of that signed
 * prefix, which the store commits alone (the lineage advances past it only, and only its plan effects
 * apply) and clears the marker. The unsigned rest was never signed, so its sequences are issued again
 * by a later issuance. A crash before that commit leaves the marker, resumed whole as any entered batch.
 */
export type DurableUnsignedBatchSignAdmission = (
	intents: readonly DurableUnsignedBatchIntent[],
	sign: (index: number) => Promise<Uint8Array>,
	context?: DurableIssueBatchSignContext,
	proceed?: (index: number) => boolean
) => Promise<readonly Uint8Array[]>;

/**
 * Builds the batch's `count` commits at firstAuthorSequence, firstAuthorSequence + 1, ... in order (or,
 * when the admission's `proceed` stopped it, the commits of the signed prefix).
 */
export type DurableBuildAndSignBatch = (
	firstAuthorSequence: number,
	nativeSignAdmission?: DurableUnsignedBatchSignAdmission
) => Promise<readonly DurableIssueCommit[]>;

export interface DurableIssueBatchInput {
	readonly scope: DurableIssueScope;
	/** 1..MAXIMUM_DURABLE_ISSUE_BATCH_COMMITS consecutive commits. */
	readonly count: number;
	/**
	 * The settlement plan revision the caller re-checked the batch's rows against (null: the scope has
	 * no plan). Checked before any crypto; a mismatch refuses with ISSUANCE_RETRY_REQUIRED and writes
	 * nothing. Native stores also bind the plan's exact bytes into the entered marker, so the plan the
	 * effects apply to at commit is the plan the caller checked.
	 */
	readonly expectedPlanRevision: number | null;
}

/**
 * Commits `count` issuance records at consecutive author sequences in ONE durable transaction: every
 * issued row, outbox row, plan effect (applied in commit order, each the same validation and one
 * revision step as a single commit's) and the lineage advance land together, or none of them do,
 * across a crash. Each commit is validated exactly as transactIssue validates a single commit.
 * A batch never resumes a single pending unsigned intent (ISSUANCE_RETRY_REQUIRED: resume it first).
 */
export type DurableTransactIssueBatch = (
	input: DurableIssueBatchInput,
	buildAndSign: DurableBuildAndSignBatch
) => Promise<readonly DurableIssueCommit[]>;

export interface DurableLineage {
	readonly exhausted: boolean;
	readonly next: number;
}

export interface DurableIssuanceOutboxRecord {
	readonly commit: DurableIssueCommit;
	readonly publishState: DurableIssuancePublishState;
}

export interface DurableOutboxPageInput {
	readonly afterKey?: readonly [string, string, number] | null;
	readonly limit?: number;
	readonly scope?: DurableIssueScope;
}

export interface DurableOutboxPublicationTransitionInput {
	readonly authorSequence: number;
	readonly digest: Uint8Array;
	readonly scope: DurableIssueScope;
}

export interface DurableIssuanceStore {
	readonly transactIssue: DurableTransactIssue;
	/** Optional: a store without it is driven one transactIssue per commit. */
	readonly transactIssueBatch?: DurableTransactIssueBatch;
	compareAndMarkOutboxPublished(input: DurableOutboxPublicationTransitionInput): Promise<void>;
	readIssued(scope: DurableIssueScope, authorSequence: number): Promise<DurableIssueCommit | null>;
	readOutboxPage(input?: DurableOutboxPageInput): Promise<readonly DurableIssuanceOutboxRecord[]>;
	readLineage(scope: DurableIssueScope): Promise<DurableLineage>;
	readSettlementPlan(scope: DurableIssueScope): Promise<SettlementPlan | null>;
	transactWriteSettlementPlan(input: {
		readonly expectedRevision: number | null;
		readonly plan: SettlementPlan;
		readonly scope: DurableIssueScope;
		/**
		 * The application declines this unconsumed hand-back record: the write must be the current plan
		 * with exactly that record dropped (and the next revision). Nothing else may change.
		 */
		readonly declineHandBack?: SettlementHandBackKey;
	}): Promise<SettlementPlan>;
	close(): Promise<void>;
}

export interface DurableIssuanceError extends Error {
	readonly code: DurableIssuanceErrorCode;
	readonly retryClass?: DurableIssuanceRetryClass;
	readonly scope?: DurableIssueScope;
}
