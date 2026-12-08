import {
	type CompactedMarkSpan,
	RICHTEXT_MARK_TYPES,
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

/** Structural ProseMirror `ReplaceStep` (compatible with `prosemirror-transform` `ReplaceStep`). */
export interface ProseMirrorReplaceStepLike {
	readonly stepType?: "replace";
	readonly from: number;
	readonly to: number;
	/** Inserted text (or ProseMirror `Slice`-like with `content.textBetween` / `textContent`). */
	readonly text?: string;
	readonly slice?: Readonly<{
		content?: Readonly<{
			size?: number;
			textBetween?(from: number, to: number, blockSeparator?: string): string;
			textContent?: string;
		}>;
	}>;
}

/** Structural ProseMirror `AddMarkStep` (compatible with `prosemirror-transform` `AddMarkStep`). */
export interface ProseMirrorAddMarkStepLike {
	readonly stepType: "addMark";
	readonly from: number;
	readonly to: number;
	readonly mark: ProseMirrorMarkLike;
}

/** Structural ProseMirror `RemoveMarkStep` (compatible with `prosemirror-transform` `RemoveMarkStep`). */
export interface ProseMirrorRemoveMarkStepLike {
	readonly stepType: "removeMark";
	readonly from: number;
	readonly to: number;
	readonly mark: ProseMirrorMarkLike;
}

export type ProseMirrorStepLike =
	| ProseMirrorReplaceStepLike
	| ProseMirrorAddMarkStepLike
	| ProseMirrorRemoveMarkStepLike;

/** Structural ProseMirror/TipTap transaction interface. */
export interface ProseMirrorTransactionLike {
	readonly steps: readonly ProseMirrorStepLike[];
	getMeta?(key: string): unknown;
}

/** Emitted minimal remote ProseMirror steps produced by `richTextDeltaToProseMirrorSteps`. */
export type RemoteProseMirrorStep =
	| Readonly<{ stepType: "replace"; from: number; to: number; text: string }>
	| Readonly<{ stepType: "addMark"; from: number; to: number; mark: Readonly<{ type: RichTextMarkType; attrs?: RichTextMarkAttrs }> }>
	| Readonly<{ stepType: "removeMark"; from: number; to: number; mark: Readonly<{ type: RichTextMarkType; attrs?: RichTextMarkAttrs }> }>;

export interface ProseMirrorAdapterOptions {
	/**
	 * Offset between ProseMirror document positions and plain-text offsets.
	 * Use `0` for flat text editors or `1` when wrapped inside a single ProseMirror `<p>` node.
	 */
	readonly docOffset?: number;
}

function extractMarkType(mark: ProseMirrorMarkLike): RichTextMarkType | null {
	const name = typeof mark.type === "string" ? mark.type : mark.type.name;
	return MARK_TYPE_SET.has(name) ? (name as RichTextMarkType) : null;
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

function extractReplaceText(step: ProseMirrorReplaceStepLike): string {
	if (typeof step.text === "string") return step.text;
	const content = step.slice?.content;
	if (content === undefined) return "";
	if (typeof content.textContent === "string") return content.textContent;
	if (typeof content.textBetween === "function" && typeof content.size === "number") {
		return content.textBetween(0, content.size, "\n");
	}
	return "";
}

/**
 * Convert local ProseMirror/TipTap steps into deterministic `v3-richtext.v1` operations,
 * advancing a local shadow state and sequence counter as each step is translated.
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
		const step = steps[i]!;
		const from = Math.max(0, step.from - offset);
		const to = Math.max(from, step.to - offset);

		if (step.stepType === "addMark") {
			const markType = extractMarkType(step.mark);
			if (markType === null || from >= to) continue;
			const attrs = extractMarkAttrs(markType, step.mark);
			const op = buildAddMarkOp(state, author, seq, from, to, markType, attrs);
			seq += 1;
			state = applyRichTextOperation(state, op);
			ops.push(op);
			continue;
		}

		if (step.stepType === "removeMark") {
			const markType = extractMarkType(step.mark);
			if (markType === null || from >= to) continue;
			const attrs = extractMarkAttrs(markType, step.mark);
			const op = buildRemoveMarkOp(state, author, seq, from, to, markType, attrs);
			seq += 1;
			state = applyRichTextOperation(state, op);
			ops.push(op);
			continue;
		}

		// ReplaceStep (insert, delete, or replaceRange).
		const insertText = extractReplaceText(step);
		if (from === to && insertText.length === 0) continue;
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
	}

	return Object.freeze({ ops: Object.freeze(ops), nextState: state, nextSeq: seq });
}

/** Compute minimal prefix/suffix text diff `[from, to, insertedText]`. */
function diffPlainText(prevText: string, nextText: string): Readonly<{ from: number; to: number; text: string }> | null {
	if (prevText === nextText) return null;
	const prevLen = prevText.length;
	const nextLen = nextText.length;
	let prefix = 0;
	const minLen = Math.min(prevLen, nextLen);
	while (prefix < minLen && prevText.charCodeAt(prefix) === nextText.charCodeAt(prefix)) {
		prefix += 1;
	}
	let suffix = 0;
	while (
		suffix < minLen - prefix &&
		prevText.charCodeAt(prevLen - 1 - suffix) === nextText.charCodeAt(nextLen - 1 - suffix)
	) {
		suffix += 1;
	}
	return {
		from: prefix,
		to: prevLen - suffix,
		text: nextText.slice(prefix, nextLen - suffix),
	};
}

function sameMarkSpan(a: CompactedMarkSpan, b: CompactedMarkSpan): boolean {
	return a.start === b.start && a.end === b.end && a.markType === b.markType && markAttrsEqual(a.attrs, b.attrs);
}

/**
 * Compute minimal remote ProseMirror/TipTap steps to transition an editor from `prevState` to `nextState`.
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
			})
		);
	}

	const marksChanged =
		textDiff !== null ||
		prevMarks.length !== nextMarks.length ||
		prevMarks.some((span, idx) => !sameMarkSpan(span, nextMarks[idx]!));

	if (marksChanged) {
		const nextLen = nextText.length;
		// Remove stale marks that are not present identically in nextMarks (clamped to post-replace length).
		for (let i = 0; i < prevMarks.length; i += 1) {
			const prevSpan = prevMarks[i]!;
			const stillExact = nextMarks.some((candidate) => sameMarkSpan(prevSpan, candidate));
			if (!stillExact) {
				const from = Math.min(prevSpan.start, nextLen);
				const to = Math.min(prevSpan.end, nextLen);
				if (from < to) {
					steps.push(
						Object.freeze({
							stepType: "removeMark" as const,
							from: from + offset,
							to: to + offset,
							mark: Object.freeze({
								type: prevSpan.markType,
								...(prevSpan.attrs !== undefined ? { attrs: prevSpan.attrs } : {}),
							}),
						})
					);
				}
			}
		}
		// Add every mark span present in nextMarks not already identical.
		for (let i = 0; i < nextMarks.length; i += 1) {
			const nextSpan = nextMarks[i]!;
			const alreadyExact = textDiff === null && prevMarks.some((candidate) => sameMarkSpan(nextSpan, candidate));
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
	/** Called when local editor transactions produce `v3-richtext.v1` operations to submit to the room. */
	readonly emitOps: (ops: readonly RichTextEditOperation[]) => void;
	/** Called when remote `v3-richtext.v1` state changes must be applied to the TipTap/ProseMirror editor. */
	readonly applyRemoteSteps: (steps: readonly RemoteProseMirrorStep[], metaKey: typeof PROSEMIRROR_REMOTE_META_KEY) => void;
}

export interface TipTapProseMirrorBinding {
	getState(): RichTextState;
	getNextSeq(): number;
	/** Feed a ProseMirror/TipTap transaction; transactions tagged with `PROSEMIRROR_REMOTE_META_KEY` are ignored cleanly. */
	handleLocalTransaction(tr: ProseMirrorTransactionLike): readonly RichTextEditOperation[];
	/** Apply a remote state update to the editor without echoing local ops back. */
	applyRemoteState(nextState: RichTextState): readonly RemoteProseMirrorStep[];
}

/** Create a loop-free TipTap/ProseMirror ↔ `v3-richtext.v1` binding. */
export function createTipTapProseMirrorBinding(config: TipTapProseMirrorBindingConfig): TipTapProseMirrorBinding {
	let state = config.initialState;
	let seq = config.initialSeq ?? 0;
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
			}
			return translated.ops;
		},
		applyRemoteState(nextState: RichTextState): readonly RemoteProseMirrorStep[] {
			const steps = richTextDeltaToProseMirrorSteps(state, nextState, { docOffset });
			state = nextState;
			if (steps.length > 0) {
				applyingRemote = true;
				try {
					config.applyRemoteSteps(steps, PROSEMIRROR_REMOTE_META_KEY);
				} finally {
					applyingRemote = false;
				}
			}
			return steps;
		},
	};
}
