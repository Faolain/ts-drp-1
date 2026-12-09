/**
 * Canonical types, constants, and bounds for `v3-richtext.v1` —
 * Native Epoch-Compacted YATA/RGA + Peritext Rich-Text Blueprint.
 */

export const RICHTEXT_ARTIFACT_ID = "v3-richtext.v1" as const;
export const RICHTEXT_RUNTIME_PROFILE = "ecmascript-2024-sync-shared-state-v1" as const;
export const RICHTEXT_SYNC_RUNTIME_PROFILE = "ecmascript-2024-sync-v1" as const;

export const RICHTEXT_MARK_TYPES = [
	"bold",
	"italic",
	"underline",
	"strike",
	"code",
	"link",
	"comment",
] as const;

export type RichTextMarkType = (typeof RICHTEXT_MARK_TYPES)[number];

export type PeritextExpandPolicy = "after" | "before" | "both" | "none";

/** Default Peritext boundary expansion policies per mark type. */
export const PERITEXT_DEFAULT_EXPAND: Readonly<Record<RichTextMarkType, PeritextExpandPolicy>> = Object.freeze({
	bold: "after",
	italic: "after",
	underline: "after",
	strike: "after",
	code: "none",
	link: "none",
	comment: "none",
});

/** Globally unique character/run identifier: `[author, seq]` where `author === ""` denotes compacted epoch base characters. */
export type RichTextItemId = readonly [author: string, seq: number];

/** Deterministic total-order operation identifier: `[lamport, author, seq]`. */
export type RichTextOpId = readonly [lamport: number, author: string, seq: number];

/** Run-length coalesced YATA/RGA text run inside an active epoch. */
export interface YataRun {
	readonly id: RichTextItemId;
	readonly len: number;
	readonly text: string;
	readonly originLeft: RichTextItemId | null;
	readonly originRight: RichTextItemId | null;
	readonly deleted: boolean;
}

/** Peritext boundary anchor bound to a YATA character ID or document boundary. */
export interface PeritextAnchor {
	readonly side: "start" | "end" | "before" | "after";
	readonly itemId: RichTextItemId | null;
}

/** Optional canonical attributes for parameterized marks (`link`, `comment`). */
export interface RichTextMarkAttrs {
	readonly href?: string;
	readonly commentId?: string;
}

/** Active-epoch Peritext mark operation. */
export interface PeritextMarkOp {
	readonly opId: RichTextOpId;
	readonly kind: "addMark" | "removeMark";
	readonly markType: RichTextMarkType;
	readonly start: PeritextAnchor;
	readonly end: PeritextAnchor;
	readonly attrs?: RichTextMarkAttrs;
}

/** Compacted, sorted, merged Peritext mark span strictly within `[0, base.text.length]`. */
export interface CompactedMarkSpan {
	readonly start: number;
	readonly end: number;
	readonly markType: RichTextMarkType;
	readonly attrs?: RichTextMarkAttrs;
	/** Preserved only when explicit boundary expansion differs from `PERITEXT_DEFAULT_EXPAND[markType]`. */
	readonly expand?: PeritextExpandPolicy;
	/** Preserved only when compacted spans of this markType have precedence order differing from sorted span order. */
	readonly order?: number;
}

/**
 * Zero-width boundary mark preserved ONLY when a shadowed mark (or boundary-suppressing removal)
 * changes formatting for freshly inserted characters at `pos` relative to adjacent visible spans.
 */
export interface CompactedBoundaryMark {
	readonly pos: number;
	readonly markType: RichTextMarkType;
	readonly attrs?: RichTextMarkAttrs;
	/** When true, suppresses adjacent span expansion at insertion gap `pos`. */
	readonly remove?: true;
}

/** Surviving visible slice `[authorIdx, oldStart, newStart, len]` referencing `RichTextPrevRemap.authors` (0 tombstones). */
export type RichTextBaseRemapSpan = readonly [authorIdx: number, oldStart: number, newStart: number, len: number];

/** Compact author-interned run-length map of surviving epoch-(E-1) slices into epoch-E's `base.text` (0 tombstones). */
export interface RichTextPrevRemap {
	readonly authors: readonly string[];
	readonly spans: readonly RichTextBaseRemapSpan[];
}

/**
 * Hard-epoch compacted canonical snapshot: flat text + normalized marks with strictly 0 tombstones.
 */
export interface RichTextBaseSnapshot {
	readonly epoch: number;
	readonly text: string;
	readonly marks: readonly CompactedMarkSpan[];
	/** Preserved only when shadowed marks remain active at zero-width insertion boundaries. */
	readonly boundaryMarks?: readonly CompactedBoundaryMark[];
	/** Compact run-length map of surviving epoch-(E-1) slices into this epoch's `base.text` (omitted when exact identity). */
	readonly prevBaseRemap?: RichTextPrevRemap;
}

/** Complete canonical state of a `v3-richtext.v1` document. */
export interface RichTextState {
	readonly version: 1;
	readonly epoch: number;
	readonly base: RichTextBaseSnapshot;
	readonly runs: readonly YataRun[];
	readonly markOps: readonly PeritextMarkOp[];
	readonly maxLamport: number;
}

/** Delete target range `[author, startSeq, len]` identifying YATA characters to tombstone. */
export type RichTextDeleteTarget = readonly [author: string, startSeq: number, len: number];

export interface RichTextInsertOperation {
	readonly action: "insert";
	readonly opId: RichTextOpId;
	readonly itemId: RichTextItemId;
	readonly originLeft: RichTextItemId | null;
	readonly originRight: RichTextItemId | null;
	readonly text: string;
	readonly sourceEpoch: number;
	readonly fallbackOffset: number;
}

export interface RichTextDeleteOperation {
	readonly action: "delete";
	readonly opId: RichTextOpId;
	readonly targets: readonly RichTextDeleteTarget[];
	readonly sourceEpoch: number;
	readonly fallbackStart: number;
	readonly fallbackEnd: number;
}

export interface RichTextAddMarkOperation {
	readonly action: "addMark";
	readonly opId: RichTextOpId;
	readonly markType: RichTextMarkType;
	readonly start: PeritextAnchor;
	readonly end: PeritextAnchor;
	readonly attrs?: RichTextMarkAttrs;
	readonly expand?: PeritextExpandPolicy;
	readonly sourceEpoch: number;
	readonly fallbackStart: number;
	readonly fallbackEnd: number;
	/** Optional covered `[author, startSeq, len]` item runs in epoch `sourceEpoch` for exact displaced-edit survival & interior recovery. */
	readonly coveredTargets?: readonly RichTextDeleteTarget[];
}

export interface RichTextRemoveMarkOperation {
	readonly action: "removeMark";
	readonly opId: RichTextOpId;
	readonly markType: RichTextMarkType;
	readonly start: PeritextAnchor;
	readonly end: PeritextAnchor;
	readonly attrs?: RichTextMarkAttrs;
	readonly sourceEpoch: number;
	readonly fallbackStart: number;
	readonly fallbackEnd: number;
	/** Optional covered `[author, startSeq, len]` item runs in epoch `sourceEpoch` for exact displaced-edit survival & interior recovery. */
	readonly coveredTargets?: readonly RichTextDeleteTarget[];
	/** Optional tombstoned leading/trailing item runs observed at doc boundaries when `start="start"` or `end="end"`. */
	readonly observedBoundaryDeletes?: readonly RichTextDeleteTarget[];
}

export interface RichTextReplaceRangeOperation {
	readonly action: "replaceRange";
	readonly opId: RichTextOpId;
	readonly deleteTargets: readonly RichTextDeleteTarget[];
	readonly insert?: Readonly<{
		itemId: RichTextItemId;
		originLeft: RichTextItemId | null;
		originRight: RichTextItemId | null;
		text: string;
	}>;
	readonly sourceEpoch: number;
	readonly fallbackStart: number;
	readonly fallbackEnd: number;
}

export interface RichTextCompactEpochOperation {
	readonly action: "compactEpoch";
}

export type RichTextEditOperation =
	| RichTextInsertOperation
	| RichTextDeleteOperation
	| RichTextAddMarkOperation
	| RichTextRemoveMarkOperation
	| RichTextReplaceRangeOperation;

export type RichTextOperation = RichTextEditOperation | RichTextCompactEpochOperation;

/** Compact integer op codes for `v3-richtext.v1` compact wire operations. */
export const RICHTEXT_COMPACT_OP_CODES = Object.freeze({
	insert: 0 as const,
	delete: 1 as const,
	addMark: 2 as const,
	removeMark: 3 as const,
	replaceRange: 4 as const,
});

export type RichTextCompactOpCode = (typeof RICHTEXT_COMPACT_OP_CODES)[keyof typeof RICHTEXT_COMPACT_OP_CODES];

/**
 * Compact YATA item reference bound to an authenticated `envelopeAuthor`:
 * - `null`: document boundary / absent origin
 * - `seq >= 0`: `[effectiveAuthor, seq]` (same writer as the authenticated envelope)
 * - `neg <= -1`: `["", -neg - 1]` (compacted epoch base character)
 * - `[otherAuthor, seq]`: foreign active-epoch writer (`otherAuthor !== ""` and `otherAuthor !== effectiveAuthor`)
 */
export type RichTextCompactItemRef = null | number | readonly [author: string, seq: number];

/**
 * Compact YATA delete / covered-target reference bound to an authenticated `envelopeAuthor`:
 * - `seq >= 0`: `[effectiveAuthor, seq, 1]` (single-char own delete)
 * - `neg <= -1`: `["", -neg - 1, 1]` (single-char base delete)
 * - `[seqOrNeg, len]` (`len > 1`): multi-char own (`>= 0`) or base (`<= -1`) target
 * - `[otherAuthor, startSeq, len]`: foreign active-epoch writer target
 */
export type RichTextCompactTargetRef =
	| number
	| readonly [seqOrNeg: number, len: number]
	| readonly [author: string, startSeq: number, len: number];

/**
 * Compact Peritext boundary anchor reference:
 * - `0`: `{ side: "start", itemId: null }`
 * - `1`: `{ side: "end", itemId: null }`
 * - `[0, itemRef]`: `{ side: "before", itemId }`
 * - `[1, itemRef]`: `{ side: "after", itemId }`
 */
export type RichTextCompactAnchorRef =
	| 0
	| 1
	| readonly [sideCode: 0 | 1, itemRef: Exclude<RichTextCompactItemRef, null>];

/**
 * Compact epoch binding:
 * - `sourceEpoch >= 0`: fresh op owned directly by `envelopeAuthor`
 * - `[targetEpoch, origEpoch]` (`0 <= origEpoch < targetEpoch`): rebased op owned by `${envelopeAuthor}\u001fe${origEpoch}`
 */
export type RichTextCompactEpochRef = number | readonly [targetEpoch: number, origEpoch: number];

export type RichTextCompactInsertTuple = readonly [
	opCode: 0,
	lamport: number,
	seq: number,
	originLeft: RichTextCompactItemRef,
	originRight: RichTextCompactItemRef,
	text: string,
	epochRef: RichTextCompactEpochRef,
	fallbackOffset: number,
];

export type RichTextCompactDeleteTuple = readonly [
	opCode: 1,
	lamport: number,
	seq: number,
	targets: readonly RichTextCompactTargetRef[],
	epochRef: RichTextCompactEpochRef,
	fallbackStart: number,
	fallbackLen: number,
];

export type RichTextCompactAddMarkTuple =
	| readonly [
			opCode: 2,
			lamport: number,
			seq: number,
			markCode: number,
			start: RichTextCompactAnchorRef,
			end: RichTextCompactAnchorRef,
			epochRef: RichTextCompactEpochRef,
			fallbackStart: number,
			fallbackLen: number,
	  ]
	| readonly [
			opCode: 2,
			lamport: number,
			seq: number,
			markCode: number,
			start: RichTextCompactAnchorRef,
			end: RichTextCompactAnchorRef,
			epochRef: RichTextCompactEpochRef,
			fallbackStart: number,
			fallbackLen: number,
			attrsVal: string | null,
	  ]
	| readonly [
			opCode: 2,
			lamport: number,
			seq: number,
			markCode: number,
			start: RichTextCompactAnchorRef,
			end: RichTextCompactAnchorRef,
			epochRef: RichTextCompactEpochRef,
			fallbackStart: number,
			fallbackLen: number,
			attrsVal: string | null,
			expandCode: number | null,
	  ]
	| readonly [
			opCode: 2,
			lamport: number,
			seq: number,
			markCode: number,
			start: RichTextCompactAnchorRef,
			end: RichTextCompactAnchorRef,
			epochRef: RichTextCompactEpochRef,
			fallbackStart: number,
			fallbackLen: number,
			attrsVal: string | null,
			expandCode: number | null,
			coveredTargets: readonly RichTextCompactTargetRef[],
	  ];

export type RichTextCompactRemoveMarkTuple =
	| readonly [
			opCode: 3,
			lamport: number,
			seq: number,
			markCode: number,
			start: RichTextCompactAnchorRef,
			end: RichTextCompactAnchorRef,
			epochRef: RichTextCompactEpochRef,
			fallbackStart: number,
			fallbackLen: number,
	  ]
	| readonly [
			opCode: 3,
			lamport: number,
			seq: number,
			markCode: number,
			start: RichTextCompactAnchorRef,
			end: RichTextCompactAnchorRef,
			epochRef: RichTextCompactEpochRef,
			fallbackStart: number,
			fallbackLen: number,
			attrsVal: string | null,
	  ]
	| readonly [
			opCode: 3,
			lamport: number,
			seq: number,
			markCode: number,
			start: RichTextCompactAnchorRef,
			end: RichTextCompactAnchorRef,
			epochRef: RichTextCompactEpochRef,
			fallbackStart: number,
			fallbackLen: number,
			attrsVal: string | null,
			coveredTargets: readonly RichTextCompactTargetRef[] | null,
	  ]
	| readonly [
			opCode: 3,
			lamport: number,
			seq: number,
			markCode: number,
			start: RichTextCompactAnchorRef,
			end: RichTextCompactAnchorRef,
			epochRef: RichTextCompactEpochRef,
			fallbackStart: number,
			fallbackLen: number,
			attrsVal: string | null,
			coveredTargets: readonly RichTextCompactTargetRef[] | null,
			observedBoundaryDeletes: readonly RichTextCompactTargetRef[],
	  ];

export type RichTextCompactReplaceRangeTuple = readonly [
	opCode: 4,
	lamport: number,
	seq: number,
	deleteTargets: readonly RichTextCompactTargetRef[],
	insert: readonly [originLeft: RichTextCompactItemRef, originRight: RichTextCompactItemRef, text: string] | null,
	epochRef: RichTextCompactEpochRef,
	fallbackStart: number,
	fallbackLen: number,
];

/** Pure compact tuple wire representation (omits redundant 64-hex author; ~22–45 B on the wire). */
export type RichTextCompactTupleOperation =
	| RichTextCompactInsertTuple
	| RichTextCompactDeleteTuple
	| RichTextCompactAddMarkTuple
	| RichTextCompactRemoveMarkTuple
	| RichTextCompactReplaceRangeTuple;

/** Action-discriminated compact wire operation compatible with `@ts-drp/protocol-v3` reducer dispatch + `executionContext.author`. */
export interface RichTextCompactActionOperation {
	readonly action: "insert" | "delete" | "addMark" | "removeMark" | "replaceRange";
	readonly c: readonly unknown[];
}

/** Union of all accepted `v3-richtext.v1` wire operation formats (verbose v1 object, compact tuple, or compact action envelope). */
export type RichTextWireOperation =
	| RichTextOperation
	| RichTextCompactTupleOperation
	| RichTextCompactActionOperation;

export const RICHTEXT_LIMITS = Object.freeze({
	maxTextLength: 262_144,
	maxTotalRunChars: 327_680,
	maxInsertLength: 65_536,
	// By pigeonhole principle runs.length <= totalRunChars always holds, making admission strictly delivery-order-independent.
	maxRuns: 327_680,
	maxMarkOps: 4_096,
	maxTotalMarkAttrChars: 131_072,
	maxAttrLength: 2_048,
	/** Maximum UTF-8 byte length of a fresh (non-namespaced) author identifier (leaves collision-free headroom for `\u001fe<epoch>`). */
	maxFreshAuthorBytes: 96,
	/** Maximum UTF-8 byte length of any author identifier including epoch namespace. */
	maxAuthorLength: 128,
	// Strictly exceeds theoretical worst-case canonical encoding (327,680 runs + prevBaseRemap + marks + boundaryMarks < 395 MiB / 46M items).
	maxSnapshotBytes: 536_870_912,
	maxSnapshotDepth: 12,
	maxSnapshotItems: 67_108_864,
});

export const RICHTEXT_SNAPSHOT_LIMITS = Object.freeze({
	maxBytes: RICHTEXT_LIMITS.maxSnapshotBytes,
	maxDepth: RICHTEXT_LIMITS.maxSnapshotDepth,
	maxItems: RICHTEXT_LIMITS.maxSnapshotItems,
});
