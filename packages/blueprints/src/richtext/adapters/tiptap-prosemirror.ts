import { encodeCompactRichTextOps } from "../compact-ops.js";
import {
	type CompactedMarkSpan,
	RICHTEXT_MARK_TYPES,
	type RichTextCompactTupleOperation,
	type RichTextEditOperation,
	type RichTextMarkAttrs,
	type RichTextMarkType,
	type RichTextState,
} from "../types.js";
import {
	applyRichTextOperation,
	buildAddMarkOp,
	buildDeleteOp,
	buildInsertOp,
	buildRemoveMarkOp,
	buildReplaceRangeOp,
	deriveNextAuthorSeq,
	getRichTextVisibleText,
	markAttrsEqual,
	resolveRichTextMarks,
} from "../yata-peritext.js";

const MARK_TYPE_SET: ReadonlySet<string> = new Set(RICHTEXT_MARK_TYPES);

/** Transaction metadata key marking a transaction originated from remote `v3-richtext.v1` sync (prevents feedback loops). */
export const PROSEMIRROR_REMOTE_META_KEY = "ts-drp-richtext-remote" as const;

/** Structural ProseMirror/TipTap mark descriptor (compatible with `prosemirror-model` `Mark`). */
export interface ProseMirrorMarkLike {
	readonly type: string | Readonly<{ name: string }>;
	readonly attrs?: Readonly<Record<string, unknown>>;
}

/** Structural ProseMirror inline/block child node inside a `Slice`'s `Fragment` or JSON `content` array. */
export interface ProseMirrorNodeLike {
	readonly type?: string | Readonly<{ name: string }>;
	readonly isText?: boolean;
	readonly isLeaf?: boolean;
	readonly text?: string;
	readonly marks?: readonly ProseMirrorMarkLike[];
	readonly content?: ProseMirrorFragmentLike | readonly ProseMirrorNodeLike[];
}

/** Structural ProseMirror `Fragment` (compatible with `prosemirror-model` `Fragment`). */
export interface ProseMirrorFragmentLike {
	readonly size?: number;
	readonly textContent?: string;
	readonly content?: readonly ProseMirrorNodeLike[];
	textBetween?(from: number, to: number, blockSeparator?: string): string;
	forEach?(f: (node: ProseMirrorNodeLike, offset: number, index: number) => void): void;
}

/** Structural ProseMirror `ReplaceStep` (compatible with native `prosemirror-transform` `ReplaceStep` & `step.toJSON()`). */
export interface ProseMirrorReplaceStepLike {
	readonly stepType?: "replace";
	readonly from: number;
	readonly to: number;
	readonly text?: string;
	readonly slice?: Readonly<{
		content?: ProseMirrorFragmentLike | readonly ProseMirrorNodeLike[];
		openStart?: number;
		openEnd?: number;
	}>;
	toJSON?(): Readonly<{ stepType?: string }>;
}

/** Structural ProseMirror `AddMarkStep` (compatible with native `prosemirror-transform` `AddMarkStep` & JSON). */
export interface ProseMirrorAddMarkStepLike {
	readonly stepType?: "addMark";
	readonly from: number;
	readonly to: number;
	readonly mark: ProseMirrorMarkLike;
	toJSON?(): Readonly<{ stepType?: string }>;
}

/** Structural ProseMirror `RemoveMarkStep` (compatible with native `prosemirror-transform` `RemoveMarkStep` & JSON). */
export interface ProseMirrorRemoveMarkStepLike {
	readonly stepType?: "removeMark";
	readonly from: number;
	readonly to: number;
	readonly mark: ProseMirrorMarkLike;
	toJSON?(): Readonly<{ stepType?: string }>;
}

/**
 * Structural base ProseMirror `Step` shape (directly assignable from native `prosemirror-transform` `Step` / `Transaction.steps`
 * without casts, including non-text steps like `AttrStep` that are safely ignored).
 */
export interface ProseMirrorGenericStepLike {
	readonly stepType?: string;
	readonly from?: number;
	readonly to?: number;
	readonly text?: string;
	readonly slice?: Readonly<{
		content?: ProseMirrorFragmentLike | readonly ProseMirrorNodeLike[];
		openStart?: number;
		openEnd?: number;
	}>;
	readonly mark?: ProseMirrorMarkLike;
	toJSON?(): Readonly<Record<string, unknown>>;
}

export type ProseMirrorStepLike =
	| ProseMirrorReplaceStepLike
	| ProseMirrorAddMarkStepLike
	| ProseMirrorRemoveMarkStepLike
	| ProseMirrorGenericStepLike;

/** Structural ProseMirror/TipTap transaction interface (directly accepts native `prosemirror-state` `Transaction`). */
export interface ProseMirrorTransactionLike {
	readonly steps: readonly ProseMirrorStepLike[];
	getMeta?(key: string): unknown;
}

/**
 * Emitted minimal remote ProseMirror steps produced by `richTextDeltaToProseMirrorSteps`.
 * For `replace` steps with non-empty `text`, hosts MUST insert explicitly unmarked text
 * (e.g. `tr.replaceWith(from, to, schema.text(text))` or `tr.setStoredMarks([]).insertText(text, from, to)`,
 * or call `applyRemoteStepsToProseMirrorTransaction`) so editor `storedMarks` never leak onto remote text.
 */
export type RemoteProseMirrorStep =
	| Readonly<{ stepType: "replace"; from: number; to: number; text: string; unmarked?: true }>
	| Readonly<{
			stepType: "addMark";
			from: number;
			to: number;
			mark: Readonly<{ type: RichTextMarkType; attrs?: RichTextMarkAttrs }>;
	  }>
	| Readonly<{
			stepType: "removeMark";
			from: number;
			to: number;
			mark: Readonly<{ type: RichTextMarkType; attrs?: RichTextMarkAttrs }>;
	  }>;

/** Minimal structural ProseMirror `Schema` interface for `applyRemoteStepsToProseMirrorTransaction`. */
export interface ProseMirrorSchemaLike {
	readonly marks: Readonly<Record<string, Readonly<{ create(attrs?: Readonly<Record<string, unknown>>): unknown }>>>;
	readonly nodes?: Readonly<
		Record<
			string,
			| Readonly<{
					create(
						attrs?: Readonly<Record<string, unknown>> | null,
						content?: unknown,
						marks?: readonly never[]
					): unknown;
			  }>
			| undefined
		>
	>;
	text(text: string, marks?: readonly never[]): unknown;
}

/** Minimal structural mutable ProseMirror `Transaction` interface for `applyRemoteStepsToProseMirrorTransaction`. */
export interface ProseMirrorMutableTransactionLike {
	readonly storedMarks?: readonly unknown[] | null;
	setStoredMarks?(marks: readonly unknown[] | null): unknown;
	replaceWith?(from: number, to: number, content: unknown): unknown;
	delete?(from: number, to: number): unknown;
	insertText?(text: string, from?: number, to?: number): unknown;
	addMark(from: number, to: number, mark: unknown): unknown;
	removeMark(from: number, to: number, mark: unknown): unknown;
	setMeta(key: string, value: unknown): unknown;
}

/**
 * Apply remote `RemoteProseMirrorStep[]` to a native ProseMirror/TipTap `Transaction` without leaking
 * active `storedMarks` or contextual formatting onto remote insertions, and tag the transaction with `PROSEMIRROR_REMOTE_META_KEY`.
 */
export function applyRemoteStepsToProseMirrorTransaction(
	tr: ProseMirrorMutableTransactionLike,
	steps: readonly RemoteProseMirrorStep[],
	schema: ProseMirrorSchemaLike
): void {
	const savedStoredMarks = tr.storedMarks;
	const hardBreakNodeType = schema.nodes?.hardBreak ?? schema.nodes?.hard_break;
	for (let i = 0; i < steps.length; i += 1) {
		const step = steps[i];
		if (step.stepType === "replace") {
			if (step.text.length === 0) {
				if (typeof tr.delete === "function") {
					tr.delete(step.from, step.to);
				} else if (typeof tr.insertText === "function") {
					tr.insertText("", step.from, step.to);
				}
			} else if (typeof tr.replaceWith === "function") {
				if (hardBreakNodeType !== undefined && step.text.includes("\n")) {
					const parts = step.text.split("\n");
					const nodes: unknown[] = [];
					for (let p = 0; p < parts.length; p += 1) {
						const chunk = parts[p];
						if (chunk.length > 0) {
							nodes.push(schema.text(chunk, []));
						}
						if (p + 1 < parts.length) {
							nodes.push(hardBreakNodeType.create(null, undefined, []));
						}
					}
					tr.replaceWith(step.from, step.to, nodes.length === 1 ? nodes[0] : nodes);
				} else {
					tr.replaceWith(step.from, step.to, schema.text(step.text, []));
				}
			} else if (typeof tr.insertText === "function") {
				tr.setStoredMarks?.([]);
				tr.insertText(step.text, step.from, step.to);
			}
		} else {
			const fallbackName = PROSEMIRROR_FALLBACK_SCHEMA_MARK_NAMES[step.mark.type];
			const markType =
				schema.marks[step.mark.type] ?? (fallbackName !== undefined ? schema.marks[fallbackName] : undefined);
			if (markType === undefined) continue;
			if (step.stepType === "addMark") {
				const pmMark = markType.create(step.mark.attrs as Record<string, unknown> | undefined);
				tr.addMark(step.from, step.to, pmMark);
			} else {
				// Pass `markType` (MarkType) so ProseMirror removes marks of that type regardless of untracked attributes (e.g. TipTap `target`/`rel`).
				tr.removeMark(step.from, step.to, markType);
			}
		}
	}
	if (savedStoredMarks !== undefined) {
		tr.setStoredMarks?.(savedStoredMarks);
	}
	tr.setMeta("addToHistory", false);
	tr.setMeta(PROSEMIRROR_REMOTE_META_KEY, true);
}

export interface ProseMirrorAdapterOptions {
	/**
	 * Offset between ProseMirror document positions and plain-text offsets.
	 * Use `0` for flat text editors or `1` when wrapped inside a single ProseMirror `<p>` node.
	 */
	readonly docOffset?: number;
}

/** Normalize both JSON-style steps and native ProseMirror `Step` instances (`toJSON().stepType` / constructor name). */
function classifyProseMirrorStep(step: ProseMirrorStepLike): "addMark" | "removeMark" | "replace" | "other" {
	const jsonStepType = step.toJSON?.()?.stepType;
	const explicit =
		typeof step.stepType === "string" ? step.stepType : typeof jsonStepType === "string" ? jsonStepType : undefined;
	if (explicit === "addMark" || explicit === "removeMark" || explicit === "replace") {
		return explicit;
	}
	if (explicit === "replaceAround") {
		throw new TypeError("unsupported ProseMirror structural step in single-textblock adapter: replaceAround");
	}
	const ctorName = (step as { constructor?: { name?: string } }).constructor?.name;
	if (ctorName === "ReplaceAroundStep" || "gapFrom" in step || "gapTo" in step) {
		throw new TypeError("unsupported ProseMirror structural step in single-textblock adapter: ReplaceAroundStep");
	}
	if (explicit !== undefined) return "other";
	if (ctorName === "AddMarkStep") return "addMark";
	if (ctorName === "RemoveMarkStep") return "removeMark";
	if (ctorName === "ReplaceStep") return "replace";
	if (typeof step.from === "number" && typeof step.to === "number" && !("mark" in step && step.mark !== undefined)) {
		return "replace";
	}
	return "other";
}

function isHighSurrogate(code: number): boolean {
	return code >= 0xd800 && code <= 0xdbff;
}

function isLowSurrogate(code: number): boolean {
	return code >= 0xdc00 && code <= 0xdfff;
}

/** Standard `prosemirror-schema-basic` mark name aliases (`strong` ↔ `bold`, `em` ↔ `italic`). */
const PROSEMIRROR_MARK_ALIASES: Readonly<Record<string, RichTextMarkType>> = Object.freeze({
	strong: "bold",
	em: "italic",
});

const PROSEMIRROR_FALLBACK_SCHEMA_MARK_NAMES: Readonly<Partial<Record<RichTextMarkType, string>>> = Object.freeze({
	bold: "strong",
	italic: "em",
});

function extractMarkType(mark: ProseMirrorMarkLike): RichTextMarkType | null {
	const name = typeof mark.type === "string" ? mark.type : mark.type.name;
	if (MARK_TYPE_SET.has(name)) return name as RichTextMarkType;
	return PROSEMIRROR_MARK_ALIASES[name] ?? null;
}

function extractMarkAttrs(markType: RichTextMarkType, mark: ProseMirrorMarkLike): RichTextMarkAttrs | undefined {
	if (mark.attrs === undefined) return undefined;
	if (markType === "link" && typeof mark.attrs.href === "string" && mark.attrs.href.length > 0) {
		return Object.freeze({ href: mark.attrs.href });
	}
	if (markType === "comment" && typeof mark.attrs.commentId === "string" && mark.attrs.commentId.length > 0) {
		return Object.freeze({ commentId: mark.attrs.commentId });
	}
	return undefined;
}

interface ExtractedSliceSegment {
	readonly start: number;
	readonly end: number;
	readonly hasExplicitMarks: boolean;
	readonly marks: readonly Readonly<{ markType: RichTextMarkType; attrs?: RichTextMarkAttrs }>[];
}

function collectFragmentTextAndMarks(
	fragment: ProseMirrorFragmentLike | readonly ProseMirrorNodeLike[],
	out: { text: string; segments: ExtractedSliceSegment[] }
): void {
	const pushMarkedText = (rawText: string, rawMarks: readonly ProseMirrorMarkLike[] | undefined): void => {
		const start = out.text.length;
		out.text += rawText;
		const end = out.text.length;
		if (end > start) {
			const marks: Array<Readonly<{ markType: RichTextMarkType; attrs?: RichTextMarkAttrs }>> = [];
			if (rawMarks !== undefined) {
				for (let m = 0; m < rawMarks.length; m += 1) {
					const rawMark = rawMarks[m];
					const markType = extractMarkType(rawMark);
					if (markType === null) continue;
					const attrs = extractMarkAttrs(markType, rawMark);
					if ((markType === "link" || markType === "comment") && attrs === undefined) continue;
					marks.push(Object.freeze({ markType, ...(attrs !== undefined ? { attrs } : {}) }));
				}
			}
			out.segments.push({
				start,
				end,
				// ProseMirror JSON text nodes omit `marks` when unformatted; treat omitted marks identically to `marks: []`.
				hasExplicitMarks: true,
				marks,
			});
		}
	};

	const visitNode = (node: ProseMirrorNodeLike): void => {
		if (typeof node.text === "string") {
			pushMarkedText(node.text, node.marks);
			return;
		}
		const typeName = typeof node.type === "string" ? node.type : node.type?.name;
		if (typeName === "hardBreak" || typeName === "hard_break") {
			// Native ProseMirror leaf nodes carry an empty `Fragment` in `content`; handle inline breaks BEFORE rejecting non-text nodes!
			pushMarkedText("\n", node.marks);
			return;
		}
		throw new TypeError(`unsupported ProseMirror non-text node in single-textblock adapter: ${typeName ?? "unknown"}`);
	};

	if (Array.isArray(fragment)) {
		for (let i = 0; i < fragment.length; i += 1) {
			visitNode(fragment[i]);
		}
		return;
	}
	const frag = fragment as ProseMirrorFragmentLike;
	if (typeof frag.forEach === "function") {
		frag.forEach((node) => visitNode(node));
		return;
	}
	if (Array.isArray(frag.content)) {
		for (let i = 0; i < frag.content.length; i += 1) {
			visitNode(frag.content[i]);
		}
	}
}

function extractReplacePayload(
	step: ProseMirrorReplaceStepLike
): Readonly<{ text: string; segments: readonly ExtractedSliceSegment[] }> {
	if (
		(typeof step.slice?.openStart === "number" && step.slice.openStart > 0) ||
		(typeof step.slice?.openEnd === "number" && step.slice.openEnd > 0)
	) {
		throw new TypeError(
			`unsupported ProseMirror open-slice block structure step (openStart=${step.slice?.openStart ?? 0}, openEnd=${step.slice?.openEnd ?? 0})`
		);
	}
	if (typeof step.text === "string") {
		return { text: step.text, segments: [] };
	}
	const content = step.slice?.content;
	if (content === undefined) return { text: "", segments: [] };
	if (Array.isArray(content)) {
		const collected = { text: "", segments: [] as ExtractedSliceSegment[] };
		collectFragmentTextAndMarks(content, collected);
		return collected;
	}
	const frag = content as ProseMirrorFragmentLike;
	if (typeof frag.forEach === "function" || Array.isArray(frag.content)) {
		const collected = { text: "", segments: [] as ExtractedSliceSegment[] };
		collectFragmentTextAndMarks(frag, collected);
		if (collected.text.length > 0 || collected.segments.length > 0) {
			return collected;
		}
	}
	if (typeof frag.textContent === "string") {
		return { text: frag.textContent, segments: [] };
	}
	if (typeof frag.textBetween === "function" && typeof frag.size === "number") {
		return { text: frag.textBetween(0, frag.size, "\n"), segments: [] };
	}
	return { text: "", segments: [] };
}

/**
 * Convert local ProseMirror/TipTap steps (both native `prosemirror-transform` instances and JSON records)
 * into deterministic `v3-richtext.v1` operations, preserving marks carried on inserted slices.
 */
export function prosemirrorStepsToRichTextOps(
	initialState: RichTextState,
	author: string,
	startSeq: number,
	steps: readonly ProseMirrorStepLike[],
	options?: ProseMirrorAdapterOptions
): Readonly<{ ops: readonly RichTextEditOperation[]; nextState: RichTextState; nextSeq: number }> {
	const offset = options?.docOffset ?? 0;
	let state = initialState;
	let seq = startSeq;
	const ops: RichTextEditOperation[] = [];

	for (let i = 0; i < steps.length; i += 1) {
		const step = steps[i];
		const kind = classifyProseMirrorStep(step);
		if (kind === "other") continue;
		const rawFrom = step.from;
		const rawTo = step.to;
		if (typeof rawFrom !== "number" || typeof rawTo !== "number") continue;
		const from = Math.max(0, rawFrom - offset);
		const to = Math.max(from, rawTo - offset);

		if (kind === "addMark") {
			const mark = "mark" in step ? step.mark : undefined;
			if (mark === undefined) continue;
			const markType = extractMarkType(mark);
			if (markType === null || from >= to) continue;
			const attrs = extractMarkAttrs(markType, mark);
			if ((markType === "link" || markType === "comment") && attrs === undefined) continue;
			const op = buildAddMarkOp(state, author, seq, from, to, markType, attrs);
			seq += 1;
			state = applyRichTextOperation(state, op);
			ops.push(op);
			continue;
		}

		if (kind === "removeMark") {
			const mark = "mark" in step ? step.mark : undefined;
			if (mark === undefined) continue;
			const markType = extractMarkType(mark);
			if (markType === null || from >= to) continue;
			const attrs = extractMarkAttrs(markType, mark);
			const op = buildRemoveMarkOp(state, author, seq, from, to, markType, attrs);
			seq += 1;
			state = applyRichTextOperation(state, op);
			ops.push(op);
			continue;
		}

		// ReplaceStep (insert, delete, or replaceRange) + any marks carried on the inserted slice!
		const payload = extractReplacePayload(step as ProseMirrorReplaceStepLike);
		let replFrom = from;
		let replTo = to;
		let insertText = payload.text;
		if (replFrom === replTo && insertText.length === 0) continue;

		// Expand mid-surrogate replacements to whole UTF-16 code-point boundaries so programmatic partial-emoji edits succeed cleanly.
		let expandedLeft = 0;
		let expandedRight = 0;
		const curText = getRichTextVisibleText(state);
		if (
			replFrom > 0 &&
			replFrom < curText.length &&
			isHighSurrogate(curText.charCodeAt(replFrom - 1)) &&
			isLowSurrogate(curText.charCodeAt(replFrom))
		) {
			replFrom -= 1;
			insertText = curText.charAt(replFrom) + insertText;
			expandedLeft = 1;
		}
		if (
			replTo > 0 &&
			replTo < curText.length &&
			isHighSurrogate(curText.charCodeAt(replTo - 1)) &&
			isLowSurrogate(curText.charCodeAt(replTo))
		) {
			insertText += curText.charAt(replTo);
			replTo += 1;
			expandedRight = 1;
		}

		if (replFrom === replTo && insertText.length > 0) {
			const op = buildInsertOp(state, author, seq, replFrom, insertText);
			seq += insertText.length;
			state = applyRichTextOperation(state, op);
			ops.push(op);
		} else if (insertText.length === 0) {
			const op = buildDeleteOp(state, author, seq, replFrom, replTo);
			seq += 1;
			state = applyRichTextOperation(state, op);
			ops.push(op);
		} else {
			const op = buildReplaceRangeOp(state, author, seq, replFrom, replTo, insertText);
			seq += insertText.length;
			state = applyRichTextOperation(state, op);
			ops.push(op);
		}

		// Reconcile explicit marks carried by inserted slice text nodes (removing any expanded marks not on the slice node, and adding slice marks).
		if (payload.segments.some((seg) => seg.hasExplicitMarks)) {
			const activeAfterInsert = resolveRichTextMarks(state);
			for (let s = 0; s < payload.segments.length; s += 1) {
				const seg = payload.segments[s];
				if (!seg.hasExplicitMarks) continue;
				const segFrom = replFrom + (s === 0 ? 0 : expandedLeft) + seg.start;
				const segTo = replFrom + expandedLeft + seg.end + (s === payload.segments.length - 1 ? expandedRight : 0);
				for (let a = 0; a < activeAfterInsert.length; a += 1) {
					const activeSpan = activeAfterInsert[a];
					if (activeSpan.end <= segFrom || activeSpan.start >= segTo) continue;
					const wanted = seg.marks.some(
						(m) => m.markType === activeSpan.markType && markAttrsEqual(m.attrs, activeSpan.attrs)
					);
					if (!wanted) {
						const remFrom = Math.max(segFrom, activeSpan.start);
						const remTo = Math.min(segTo, activeSpan.end);
						if (remFrom < remTo) {
							const remOp = buildRemoveMarkOp(
								state,
								author,
								seq,
								remFrom,
								remTo,
								activeSpan.markType,
								activeSpan.attrs
							);
							seq += 1;
							state = applyRichTextOperation(state, remOp);
							ops.push(remOp);
						}
					}
				}
				for (let m = 0; m < seg.marks.length; m += 1) {
					const sliceMark = seg.marks[m];
					// Skip emitting a redundant `addMark` when Peritext expansion already covers the entire segment with the identical mark!
					let alreadyCovered = false;
					let coveredThrough = segFrom;
					for (let a = 0; a < activeAfterInsert.length; a += 1) {
						const activeSpan = activeAfterInsert[a];
						if (activeSpan.markType !== sliceMark.markType || !markAttrsEqual(activeSpan.attrs, sliceMark.attrs)) {
							continue;
						}
						if (activeSpan.start <= coveredThrough && activeSpan.end > coveredThrough) {
							coveredThrough = activeSpan.end;
							if (coveredThrough >= segTo) {
								alreadyCovered = true;
								break;
							}
						}
					}
					if (alreadyCovered) continue;
					const markOp = buildAddMarkOp(state, author, seq, segFrom, segTo, sliceMark.markType, sliceMark.attrs);
					seq += 1;
					state = applyRichTextOperation(state, markOp);
					ops.push(markOp);
				}
			}
		}
	}

	return Object.freeze({ ops: Object.freeze(ops), nextState: state, nextSeq: seq });
}

/** Compute minimal prefix/suffix text diff `[from, to, insertedText]`. */
function diffPlainText(
	prevText: string,
	nextText: string
): Readonly<{ from: number; to: number; text: string }> | null {
	if (prevText === nextText) return null;
	const prevLen = prevText.length;
	const nextLen = nextText.length;
	let prefix = 0;
	const minLen = Math.min(prevLen, nextLen);
	while (prefix < minLen && prevText.charCodeAt(prefix) === nextText.charCodeAt(prefix)) {
		prefix += 1;
	}
	// Never split a UTF-16 surrogate pair at the diff prefix boundary!
	if (
		prefix > 0 &&
		((prefix < prevLen &&
			isHighSurrogate(prevText.charCodeAt(prefix - 1)) &&
			isLowSurrogate(prevText.charCodeAt(prefix))) ||
			(prefix < nextLen &&
				isHighSurrogate(nextText.charCodeAt(prefix - 1)) &&
				isLowSurrogate(nextText.charCodeAt(prefix))))
	) {
		prefix -= 1;
	}
	let suffix = 0;
	while (
		suffix < minLen - prefix &&
		prevText.charCodeAt(prevLen - 1 - suffix) === nextText.charCodeAt(nextLen - 1 - suffix)
	) {
		suffix += 1;
	}
	// Never split a UTF-16 surrogate pair at the diff suffix boundary!
	if (
		suffix > 0 &&
		((prevLen - suffix > 0 &&
			isHighSurrogate(prevText.charCodeAt(prevLen - suffix - 1)) &&
			isLowSurrogate(prevText.charCodeAt(prevLen - suffix))) ||
			(nextLen - suffix > 0 &&
				isHighSurrogate(nextText.charCodeAt(nextLen - suffix - 1)) &&
				isLowSurrogate(nextText.charCodeAt(nextLen - suffix))))
	) {
		suffix -= 1;
	}
	return {
		from: prefix,
		to: prevLen - suffix,
		text: nextText.slice(prefix, nextLen - suffix),
	};
}

/** Map a position from pre-replace coordinates to post-replace coordinates (`assoc`: -1 keeps left, +1 shifts right on insert at boundary). */
function mapPositionThroughReplace(
	pos: number,
	diffFrom: number,
	diffTo: number,
	insertedLen: number,
	assoc: -1 | 1
): number {
	const delta = insertedLen - (diffTo - diffFrom);
	if (pos < diffFrom) return pos;
	if (pos > diffTo) return pos + delta;
	if (diffFrom === diffTo && pos === diffFrom) {
		return assoc > 0 ? pos + insertedLen : pos;
	}
	return assoc > 0 ? diffFrom + insertedLen : diffFrom;
}

function sameMarkSpan(a: CompactedMarkSpan, b: CompactedMarkSpan): boolean {
	return a.start === b.start && a.end === b.end && a.markType === b.markType && markAttrsEqual(a.attrs, b.attrs);
}

/**
 * Replacement maps span starts monotonically. Skip only strictly earlier starts, since
 * several marks can share a start and a replacement can map distinct starts to one gap.
 * Canonical projections have at most one span per mark type at each start. Base-only
 * snapshots can supply spans in arbitrary order, so retain the full scan for those.
 * @param spans - Spans from the opposite projection.
 * @returns A membership check for one pass through the query spans.
 */
function createSpanMatcher(spans: readonly CompactedMarkSpan[]): (query: CompactedMarkSpan) => boolean {
	const sorted = spans.every((span, i) => i === 0 || spans[i - 1].start <= span.start);
	let cursor = 0;
	let lastStart = -1;
	return (query) => {
		if (!sorted || !(query.start >= lastStart)) return spans.some((span) => sameMarkSpan(query, span));
		lastStart = query.start;
		while (cursor < spans.length && spans[cursor].start < query.start) cursor += 1;
		for (let i = cursor; i < spans.length && spans[i].start === query.start; i += 1) {
			if (sameMarkSpan(query, spans[i])) return true;
		}
		return false;
	};
}

/**
 * Compute minimal remote ProseMirror/TipTap steps to transition an editor from `prevState` to `nextState`,
 * mapping stale mark ranges accurately into post-replacement coordinates before removal.
 */
export function richTextDeltaToProseMirrorSteps(
	prevState: RichTextState,
	nextState: RichTextState,
	options?: ProseMirrorAdapterOptions
): readonly RemoteProseMirrorStep[] {
	const offset = options?.docOffset ?? 0;
	const steps: RemoteProseMirrorStep[] = [];
	const prevText = getRichTextVisibleText(prevState);
	const nextText = getRichTextVisibleText(nextState);
	const textDiff = diffPlainText(prevText, nextText);

	const prevMarks = resolveRichTextMarks(prevState);
	const nextMarks = resolveRichTextMarks(nextState);

	if (textDiff !== null) {
		steps.push(
			Object.freeze({
				stepType: "replace" as const,
				from: textDiff.from + offset,
				to: textDiff.to + offset,
				text: textDiff.text,
				...(textDiff.text.length > 0 ? { unmarked: true as const } : {}),
			})
		);
	}

	const marksChanged =
		textDiff !== null ||
		prevMarks.length !== nextMarks.length ||
		prevMarks.some((span, idx) => !sameMarkSpan(span, nextMarks[idx]));

	if (marksChanged) {
		const nextLen = nextText.length;
		const hasNext = createSpanMatcher(nextMarks);
		const hasPrev = textDiff === null ? createSpanMatcher(prevMarks) : undefined;
		// Every inherited mark is checked against the same inserted interval.
		const coveringInsert =
			textDiff !== null && textDiff.text.length > 0
				? nextMarks.filter((span) => span.start <= textDiff.from && span.end >= textDiff.from + textDiff.text.length)
				: [];
		// Map previous mark ranges through any text replacement so removals target their EXACT post-replace positions!
		for (let i = 0; i < prevMarks.length; i += 1) {
			const prevSpan = prevMarks[i];
			const mappedStart =
				textDiff === null
					? prevSpan.start
					: Math.max(
							0,
							Math.min(
								mapPositionThroughReplace(prevSpan.start, textDiff.from, textDiff.to, textDiff.text.length, 1),
								nextLen
							)
						);
			const mappedEnd =
				textDiff === null
					? prevSpan.end
					: Math.max(
							mappedStart,
							Math.min(
								mapPositionThroughReplace(prevSpan.end, textDiff.from, textDiff.to, textDiff.text.length, -1),
								nextLen
							)
						);
			const mappedSpan: CompactedMarkSpan = {
				start: mappedStart,
				end: mappedEnd,
				markType: prevSpan.markType,
				...(prevSpan.attrs !== undefined ? { attrs: prevSpan.attrs } : {}),
			};
			const stillExact = hasNext(mappedSpan);
			if (!stillExact && mappedStart < mappedEnd) {
				steps.push(
					Object.freeze({
						stepType: "removeMark" as const,
						from: mappedStart + offset,
						to: mappedEnd + offset,
						mark: Object.freeze({
							type: prevSpan.markType,
							...(prevSpan.attrs !== undefined ? { attrs: prevSpan.attrs } : {}),
						}),
					})
				);
			}
			// Guard against ProseMirror `Transaction.insertText` inheriting contextual marks:
			// - non-empty replace (`from < to`): inherits `marksAcross(from, to)`
			// - insertion at `from > 0`: inherits `$from.marks()` from char `from - 1`
			// - insertion at `from === 0`: inherits `$from.marks()` from char `0`
			const inheritsAtInsert =
				textDiff !== null &&
				textDiff.text.length > 0 &&
				((textDiff.from < textDiff.to && prevSpan.start < textDiff.to && prevSpan.end > textDiff.from) ||
					(textDiff.from > 0 && prevSpan.start < textDiff.from && prevSpan.end >= textDiff.from) ||
					(textDiff.from === 0 && prevSpan.start === 0 && prevSpan.end > 0));
			if (inheritsAtInsert) {
				const insStart = textDiff.from;
				const insEnd = textDiff.from + textDiff.text.length;
				const coveredInNext = coveringInsert.some(
					(candidate) => candidate.markType === prevSpan.markType && markAttrsEqual(candidate.attrs, prevSpan.attrs)
				);
				if (!coveredInNext) {
					steps.push(
						Object.freeze({
							stepType: "removeMark" as const,
							from: insStart + offset,
							to: insEnd + offset,
							mark: Object.freeze({
								type: prevSpan.markType,
								...(prevSpan.attrs !== undefined ? { attrs: prevSpan.attrs } : {}),
							}),
						})
					);
				}
			}
		}
		// Add every mark span present in nextMarks not already matched verbatim after mapping.
		for (let i = 0; i < nextMarks.length; i += 1) {
			const nextSpan = nextMarks[i];
			const alreadyExact = hasPrev?.(nextSpan) === true;
			if (!alreadyExact && nextSpan.start < nextSpan.end) {
				steps.push(
					Object.freeze({
						stepType: "addMark" as const,
						from: nextSpan.start + offset,
						to: nextSpan.end + offset,
						mark: Object.freeze({
							type: nextSpan.markType,
							...(nextSpan.attrs !== undefined ? { attrs: nextSpan.attrs } : {}),
						}),
					})
				);
			}
		}
	}

	return Object.freeze(steps);
}

/** Structural TipTap/ProseMirror host binding callback contract. */
export interface TipTapProseMirrorBindingConfig {
	readonly author: string;
	readonly initialState: RichTextState;
	readonly initialSeq?: number;
	readonly docOffset?: number;
	emitOps(ops: readonly RichTextEditOperation[]): void;
	/** Optional compact wire-format emitter (omits redundant 64-hex author string; 4x-17x smaller per op). */
	emitCompactOps?(ops: readonly RichTextCompactTupleOperation[]): void;
	applyRemoteSteps(steps: readonly RemoteProseMirrorStep[], metaKey: typeof PROSEMIRROR_REMOTE_META_KEY): void;
}

export interface TipTapProseMirrorBinding {
	getState(): RichTextState;
	getNextSeq(): number;
	handleLocalTransaction(tr: ProseMirrorTransactionLike): readonly RichTextEditOperation[];
	applyRemoteState(nextState: RichTextState): readonly RemoteProseMirrorStep[];
}

/** Create a loop-free TipTap/ProseMirror ↔ `v3-richtext.v1` binding. */
export function createTipTapProseMirrorBinding(config: TipTapProseMirrorBindingConfig): TipTapProseMirrorBinding {
	let state = config.initialState;
	let seq = Math.max(config.initialSeq ?? 0, deriveNextAuthorSeq(config.initialState, config.author));
	let applyingRemote = false;
	const docOffset = config.docOffset ?? 0;

	return {
		getState: () => state,
		getNextSeq: () => seq,
		handleLocalTransaction(tr: ProseMirrorTransactionLike): readonly RichTextEditOperation[] {
			if (applyingRemote || tr.getMeta?.(PROSEMIRROR_REMOTE_META_KEY) === true) {
				return Object.freeze([]);
			}
			const translated = prosemirrorStepsToRichTextOps(state, config.author, seq, tr.steps, { docOffset });
			state = translated.nextState;
			seq = translated.nextSeq;
			if (translated.ops.length > 0) {
				config.emitOps(translated.ops);
				if (config.emitCompactOps !== undefined) {
					config.emitCompactOps(encodeCompactRichTextOps(translated.ops, config.author));
				}
			}
			return translated.ops;
		},
		applyRemoteState(nextState: RichTextState): readonly RemoteProseMirrorStep[] {
			const steps = richTextDeltaToProseMirrorSteps(state, nextState, { docOffset });
			if (steps.length > 0) {
				applyingRemote = true;
				try {
					config.applyRemoteSteps(steps, PROSEMIRROR_REMOTE_META_KEY);
				} finally {
					applyingRemote = false;
				}
			}
			state = nextState;
			seq = Math.max(seq, deriveNextAuthorSeq(nextState, config.author));
			return steps;
		},
	};
}
