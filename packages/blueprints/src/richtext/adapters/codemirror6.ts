import {
	type PeritextAnchor,
	type RichTextCompactTupleOperation,
	type RichTextEditOperation,
	type RichTextState,
} from "../types.js";
import { encodeCompactRichTextOps } from "../compact-ops.js";
import {
	applyRichTextOperation,
	buildAddMarkOp,
	buildDeleteOp,
	buildInsertOp,
	buildRemoveMarkOp,
	buildReplaceRangeOp,
	deriveNextAuthorSeq,
	getRichTextVisibleText,
	resolveAnchorToVisibleOffset,
	resolveRichTextMarks,
} from "../yata-peritext.js";
import { captureRelativeCursor } from "./ephemeral-cursors.js";

/** Annotation identifier tagging remote CodeMirror 6 transactions (prevents feedback loops). */
export const CODEMIRROR_REMOTE_ANNOTATION = "ts-drp-richtext-remote" as const;

/** Structural CodeMirror 6 `Text` slice interface (compatible with `@codemirror/state` `Text`). */
export interface CodeMirrorTextLike {
	readonly length: number;
	toString(): string;
}

/** Structural CodeMirror 6 `ChangeSet` interface (compatible with `@codemirror/state` `ChangeSet`). */
export interface CodeMirrorChangeSetLike {
	readonly empty?: boolean;
	iterChanges(
		f: (fromA: number, toA: number, fromB: number, toB: number, inserted: CodeMirrorTextLike | string) => void
	): void;
}

/** CodeMirror 6 `ChangeSpec` unit emitted for remote updates. */
export interface CodeMirrorChangeSpec {
	readonly from: number;
	readonly to: number;
	readonly insert: string;
}

/** CodeMirror 6 single-range selection (`anchor` and `head` UTF-16 offsets). */
export interface CodeMirrorSelectionRange {
	readonly anchor: number;
	readonly head: number;
}

/** Structural CodeMirror 6 transaction update interface. */
export interface CodeMirrorUpdateLike {
	readonly changes: CodeMirrorChangeSetLike;
	readonly isRemote?: boolean;
	annotation?(key: string): unknown;
}

function isHighSurrogate(code: number): boolean {
	return code >= 0xd800 && code <= 0xdbff;
}

function isLowSurrogate(code: number): boolean {
	return code >= 0xdc00 && code <= 0xdfff;
}

/** Normalize line endings (`\r\n` and `\r` -> `\n`) to match CodeMirror 6's internal document model. */
function normalizeCodeMirrorText(text: string): string {
	return text.includes("\r") ? text.replace(/\r\n|\r/g, "\n") : text;
}

/** Map a CodeMirror 6 normalized offset (`\r\n` counts as 1) to the exact raw UTF-16 offset in `rawText`. */
function cmOffsetToRawOffset(rawText: string, cmOffset: number): number {
	const target = Math.max(0, cmOffset);
	if (!rawText.includes("\r")) return Math.min(target, rawText.length);
	let rawIdx = 0;
	let cmIdx = 0;
	while (rawIdx < rawText.length && cmIdx < target) {
		if (rawText.charCodeAt(rawIdx) === 13 && rawIdx + 1 < rawText.length && rawText.charCodeAt(rawIdx + 1) === 10) {
			rawIdx += 2;
		} else {
			rawIdx += 1;
		}
		cmIdx += 1;
	}
	return rawIdx;
}

/** Map a raw CRDT UTF-16 offset in `rawText` to the exact CodeMirror 6 normalized offset (`\r\n` counts as 1). */
function rawOffsetToCmOffset(rawText: string, rawOffset: number): number {
	const target = Math.max(0, Math.min(rawOffset, rawText.length));
	if (!rawText.includes("\r")) return target;
	let rawIdx = 0;
	let cmIdx = 0;
	while (rawIdx < target) {
		if (rawText.charCodeAt(rawIdx) === 13 && rawIdx + 1 < rawText.length && rawText.charCodeAt(rawIdx + 1) === 10) {
			if (rawIdx + 1 < target) {
				rawIdx += 2;
				cmIdx += 1;
			} else {
				break;
			}
		} else {
			rawIdx += 1;
			cmIdx += 1;
		}
	}
	return cmIdx;
}

/**
 * Convert a local CodeMirror 6 `ChangeSet` into `v3-richtext.v1` operations,
 * translating normalized CodeMirror line-ending offsets cleanly into raw CRDT UTF-16 offsets.
 */
export function codeMirrorChangeSetToRichTextOps(
	initialState: RichTextState,
	author: string,
	startSeq: number,
	changeSet: CodeMirrorChangeSetLike
): Readonly<{ ops: readonly RichTextEditOperation[]; nextState: RichTextState; nextSeq: number }> {
	if (changeSet.empty === true) {
		return Object.freeze({ ops: Object.freeze([]), nextState: initialState, nextSeq: startSeq });
	}
	const rawInitialText = getRichTextVisibleText(initialState);
	let state = initialState;
	let seq = startSeq;
	let offsetDelta = 0;
	const ops: RichTextEditOperation[] = [];

	changeSet.iterChanges((fromA, toA, _fromB, _toB, inserted) => {
		const rawInsert = typeof inserted === "string" ? inserted : inserted.toString();
		let insertText = normalizeCodeMirrorText(rawInsert);
		const rawFromA = cmOffsetToRawOffset(rawInitialText, fromA);
		const rawToA = cmOffsetToRawOffset(rawInitialText, toA);
		let from = Math.max(0, rawFromA + offsetDelta);
		let to = Math.max(from, rawToA + offsetDelta);
		if (from === to && insertText.length === 0) return;

		const curText = getRichTextVisibleText(state);
		// 1. Expand mid-surrogate replacements to whole UTF-16 code-point boundaries so programmatic partial-emoji edits succeed cleanly.
		if (
			from > 0 &&
			from < curText.length &&
			isHighSurrogate(curText.charCodeAt(from - 1)) &&
			isLowSurrogate(curText.charCodeAt(from))
		) {
			from -= 1;
			insertText = curText.charAt(from) + insertText;
		}
		if (
			to > 0 &&
			to < curText.length &&
			isHighSurrogate(curText.charCodeAt(to - 1)) &&
			isLowSurrogate(curText.charCodeAt(to))
		) {
			insertText += curText.charAt(to);
			to += 1;
		}
		// 2. Prevent a local edit from juxtaposing any preceding standalone `\r` sequence with a following `\n`
		//    (which would collapse distinct line breaks into CRLF!), reconciling BOTH restored AND inherited marks.
		let rewrittenCrRange:
			| Readonly<{
					start: number;
					end: number;
					marks: readonly Readonly<{
						start: number;
						end: number;
						markType: import("../types.js").RichTextMarkType;
						attrs?: import("../types.js").RichTextMarkAttrs;
						expand?: import("../types.js").PeritextExpandPolicy;
					}>[];
			  }>
			| undefined;
		if (
			from > 0 &&
			curText.charCodeAt(from - 1) === 13 &&
			((insertText.length > 0 && insertText.charCodeAt(0) === 10) ||
				(insertText.length === 0 && to < curText.length && curText.charCodeAt(to) === 10))
		) {
			let crStart = from;
			while (crStart > 0 && curText.charCodeAt(crStart - 1) === 13) {
				crStart -= 1;
			}
			const crCount = from - crStart;
			const origCrEnd = from;
			from = crStart;
			insertText = "\n".repeat(crCount) + insertText;
			const crMarks = resolveRichTextMarks(state)
				.filter((sp) => sp.end > crStart && sp.start < origCrEnd)
				.map((sp) => ({
					start: Math.max(sp.start, crStart),
					end: Math.min(sp.end, origCrEnd),
					markType: sp.markType,
					...(sp.attrs !== undefined ? { attrs: sp.attrs } : {}),
					...(sp.expand !== undefined ? { expand: sp.expand } : {}),
				}));
			rewrittenCrRange = { start: crStart, end: origCrEnd, marks: crMarks };
		}

		if (from === to && insertText.length > 0) {
			const op = buildInsertOp(state, author, seq, from, insertText);
			seq += insertText.length;
			state = applyRichTextOperation(state, op);
			ops.push(op);
		} else if (insertText.length === 0) {
			const op = buildDeleteOp(state, author, seq, from, to);
			seq += 1;
			state = applyRichTextOperation(state, op);
			ops.push(op);
		} else {
			const op = buildReplaceRangeOp(state, author, seq, from, to, insertText);
			seq += insertText.length;
			state = applyRichTextOperation(state, op);
			ops.push(op);
		}
		if (rewrittenCrRange !== undefined) {
			const activeNow = resolveRichTextMarks(state);
			// First remove any inherited marks (e.g. expand="after" from preceding character) not originally on the rewritten `\r` chars.
			for (let a = 0; a < activeNow.length; a += 1) {
				const cur = activeNow[a]!;
				const ovStart = Math.max(cur.start, rewrittenCrRange.start);
				const ovEnd = Math.min(cur.end, rewrittenCrRange.end);
				if (ovStart >= ovEnd) continue;
				const matchingWanted = rewrittenCrRange.marks
					.filter(
						(sp) =>
							sp.markType === cur.markType &&
							sp.attrs?.href === cur.attrs?.href &&
							sp.attrs?.commentId === cur.attrs?.commentId &&
							sp.end > ovStart &&
							sp.start < ovEnd
					)
					.sort((x, y) => x.start - y.start);
				let cursor = ovStart;
				for (let w = 0; w < matchingWanted.length; w += 1) {
					const want = matchingWanted[w]!;
					if (want.start > cursor) {
						const remOp = buildRemoveMarkOp(state, author, seq, cursor, want.start, cur.markType, cur.attrs);
						seq += 1;
						state = applyRichTextOperation(state, remOp);
						ops.push(remOp);
					}
					if (want.end > cursor) cursor = want.end;
				}
				if (cursor < ovEnd) {
					const remOp = buildRemoveMarkOp(state, author, seq, cursor, ovEnd, cur.markType, cur.attrs);
					seq += 1;
					state = applyRichTextOperation(state, remOp);
					ops.push(remOp);
				}
			}
			// Then restore any original `\r` marks missing after replacement.
			const activeAfterRem = resolveRichTextMarks(state);
			for (let m = 0; m < rewrittenCrRange.marks.length; m += 1) {
				const sp = rewrittenCrRange.marks[m]!;
				const alreadyActive = activeAfterRem.some(
					(cur) =>
						cur.start <= sp.start &&
						cur.end >= sp.end &&
						cur.markType === sp.markType &&
						cur.attrs?.href === sp.attrs?.href &&
						cur.attrs?.commentId === sp.attrs?.commentId
				);
				if (!alreadyActive) {
					const markOp = buildAddMarkOp(state, author, seq, sp.start, sp.end, sp.markType, sp.attrs, sp.expand);
					seq += 1;
					state = applyRichTextOperation(state, markOp);
					ops.push(markOp);
				}
			}
		}
		offsetDelta += insertText.length - (to - from);
	});

	return Object.freeze({ ops: Object.freeze(ops), nextState: state, nextSeq: seq });
}

/** Check whether a captured Peritext anchor still exists in `state` (false when speculative local items were rolled back!). */
function hasCursorAnchorInState(state: RichTextState, anchor: PeritextAnchor): boolean {
	if (anchor.side === "start" || anchor.side === "end" || anchor.itemId === null) return true;
	const [author, seq] = anchor.itemId;
	if (author === "") return seq >= 0 && seq < state.base.text.length;
	for (let i = 0; i < state.runs.length; i += 1) {
		const run = state.runs[i]!;
		if (run.id[0] === author && seq >= run.id[1] && seq < run.id[1] + run.len) {
			return true;
		}
	}
	return false;
}

/** Map a single cursor offset across a replacement `[from, to) -> insertedLen`. */
export function mapOffsetAcrossChange(offset: number, from: number, to: number, insertedLen: number): number {
	if (offset <= from) return offset;
	if (offset >= to) return offset + insertedLen - (to - from);
	return from + insertedLen;
}

/**
 * Compute minimal CodeMirror 6 `ChangeSpec[]` and exact YATA-anchored mapped selection for transitioning `prevState -> nextState`.
 * Translates between raw CRDT UTF-16 offsets and CodeMirror 6's normalized LF coordinate space (`\r\n` / `\r` -> `\n`).
 */
export function richTextDeltaToCodeMirrorChanges(
	prevState: RichTextState,
	nextState: RichTextState,
	selection?: CodeMirrorSelectionRange
): Readonly<{ changes: readonly CodeMirrorChangeSpec[]; selection?: CodeMirrorSelectionRange }> {
	const prevRaw = getRichTextVisibleText(prevState);
	const nextRaw = getRichTextVisibleText(nextState);
	const prevText = normalizeCodeMirrorText(prevRaw);
	const nextText = normalizeCodeMirrorText(nextRaw);
	if (prevText === nextText) {
		let unchangedMappedSel = selection;
		if (selection !== undefined && prevState.epoch === nextState.epoch && prevState !== nextState) {
			const rel = captureRelativeCursor(
				prevState,
				cmOffsetToRawOffset(prevRaw, selection.anchor),
				cmOffsetToRawOffset(prevRaw, selection.head)
			);
			const nextAnchor = hasCursorAnchorInState(nextState, rel.anchor)
				? rawOffsetToCmOffset(nextRaw, resolveAnchorToVisibleOffset(nextState, rel.anchor))
				: Math.max(0, Math.min(selection.anchor, nextText.length));
			const nextHead = hasCursorAnchorInState(nextState, rel.head)
				? rawOffsetToCmOffset(nextRaw, resolveAnchorToVisibleOffset(nextState, rel.head))
				: Math.max(0, Math.min(selection.head, nextText.length));
			unchangedMappedSel = Object.freeze({ anchor: nextAnchor, head: nextHead });
		}
		return Object.freeze({
			changes: Object.freeze([]),
			...(unchangedMappedSel !== undefined ? { selection: unchangedMappedSel } : {}),
		});
	}
	const prevLen = prevText.length;
	const nextLen = nextText.length;
	const minLen = Math.min(prevLen, nextLen);
	let prefix = 0;
	while (prefix < minLen && prevText.charCodeAt(prefix) === nextText.charCodeAt(prefix)) {
		prefix += 1;
	}
	// Never split a UTF-16 surrogate pair at the diff prefix boundary!
	if (
		prefix > 0 &&
		((prefix < prevLen && isHighSurrogate(prevText.charCodeAt(prefix - 1)) && isLowSurrogate(prevText.charCodeAt(prefix))) ||
			(prefix < nextLen && isHighSurrogate(nextText.charCodeAt(prefix - 1)) && isLowSurrogate(nextText.charCodeAt(prefix))))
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
	const from = prefix;
	const to = prevLen - suffix;
	const insert = nextText.slice(prefix, nextLen - suffix);
	const spec: CodeMirrorChangeSpec = Object.freeze({ from, to, insert });

	let mappedSelection: CodeMirrorSelectionRange | undefined;
	if (selection !== undefined) {
		if (prevState.epoch === nextState.epoch) {
			// Same epoch: use exact YATA relative-position resolution when the anchor exists in `nextState`,
			// and fall back to text-change offset mapping when speculative local items were rolled back!
			const rel = captureRelativeCursor(
				prevState,
				cmOffsetToRawOffset(prevRaw, selection.anchor),
				cmOffsetToRawOffset(prevRaw, selection.head)
			);
			const mappedAnchor = hasCursorAnchorInState(nextState, rel.anchor)
				? rawOffsetToCmOffset(nextRaw, resolveAnchorToVisibleOffset(nextState, rel.anchor))
				: Math.max(0, Math.min(mapOffsetAcrossChange(selection.anchor, from, to, insert.length), nextLen));
			const mappedHead = hasCursorAnchorInState(nextState, rel.head)
				? rawOffsetToCmOffset(nextRaw, resolveAnchorToVisibleOffset(nextState, rel.head))
				: Math.max(0, Math.min(mapOffsetAcrossChange(selection.head, from, to, insert.length), nextLen));
			mappedSelection = Object.freeze({ anchor: mappedAnchor, head: mappedHead });
		} else {
			// Cross-epoch rollover: fallback to change-offset mapping clamped to new CodeMirror document bounds.
			mappedSelection = Object.freeze({
				anchor: Math.max(0, Math.min(mapOffsetAcrossChange(selection.anchor, from, to, insert.length), nextLen)),
				head: Math.max(0, Math.min(mapOffsetAcrossChange(selection.head, from, to, insert.length), nextLen)),
			});
		}
	}

	return Object.freeze({
		changes: Object.freeze([spec]),
		...(mappedSelection !== undefined ? { selection: mappedSelection } : {}),
	});
}

export interface CodeMirror6BindingConfig {
	readonly author: string;
	readonly initialState: RichTextState;
	readonly initialSeq?: number;
	readonly emitOps: (ops: readonly RichTextEditOperation[]) => void;
	/** Optional compact wire-format emitter (omits redundant 64-hex author string; 4x-17x smaller per op). */
	readonly emitCompactOps?: (ops: readonly RichTextCompactTupleOperation[]) => void;
	readonly dispatchRemote: (
		changes: readonly CodeMirrorChangeSpec[],
		mappedSelection: CodeMirrorSelectionRange | undefined,
		annotationKey: typeof CODEMIRROR_REMOTE_ANNOTATION
	) => void;
	readonly getSelection?: () => CodeMirrorSelectionRange | undefined;
}

export interface CodeMirror6Binding {
	getState(): RichTextState;
	getNextSeq(): number;
	handleLocalUpdate(update: CodeMirrorUpdateLike): readonly RichTextEditOperation[];
	applyRemoteState(nextState: RichTextState): readonly CodeMirrorChangeSpec[];
}

/** Create a loop-free CodeMirror 6 ↔ `v3-richtext.v1` binding. */
export function createCodeMirror6Binding(config: CodeMirror6BindingConfig): CodeMirror6Binding {
	let state = config.initialState;
	let seq = Math.max(config.initialSeq ?? 0, deriveNextAuthorSeq(config.initialState, config.author));
	let applyingRemote = false;

	return {
		getState: () => state,
		getNextSeq: () => seq,
		handleLocalUpdate(update: CodeMirrorUpdateLike): readonly RichTextEditOperation[] {
			if (
				applyingRemote ||
				update.isRemote === true ||
				update.annotation?.(CODEMIRROR_REMOTE_ANNOTATION) === true
			) {
				return Object.freeze([]);
			}
			const translated = codeMirrorChangeSetToRichTextOps(state, config.author, seq, update.changes);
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
		applyRemoteState(nextState: RichTextState): readonly CodeMirrorChangeSpec[] {
			const currentSelection = config.getSelection?.();
			const delta = richTextDeltaToCodeMirrorChanges(state, nextState, currentSelection);
			const selectionChanged =
				currentSelection !== undefined &&
				delta.selection !== undefined &&
				(delta.selection.anchor !== currentSelection.anchor || delta.selection.head !== currentSelection.head);
			if (delta.changes.length > 0 || selectionChanged) {
				applyingRemote = true;
				try {
					config.dispatchRemote(delta.changes, delta.selection, CODEMIRROR_REMOTE_ANNOTATION);
				} finally {
					applyingRemote = false;
				}
			}
			// Commit new state & seq ONLY after editor dispatch succeeds so failed dispatches remain cleanly retryable!
			state = nextState;
			seq = Math.max(seq, deriveNextAuthorSeq(nextState, config.author));
			return delta.changes;
		},
	};
}
