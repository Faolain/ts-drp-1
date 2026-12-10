import { decodeCanonical, encodeCanonical } from "@ts-drp/canonical";

import {
	type CompactedBoundaryMark,
	type CompactedMarkSpan,
	type PeritextAnchor,
	type PeritextExpandPolicy,
	type PeritextMarkOp,
	RICHTEXT_ARTIFACT_ID,
	RICHTEXT_LIMITS,
	RICHTEXT_MARK_TYPES,
	RICHTEXT_RUNTIME_PROFILE,
	RICHTEXT_SNAPSHOT_LIMITS,
	RICHTEXT_SYNC_RUNTIME_PROFILE,
	type RichTextAddMarkOperation,
	type RichTextBaseRemapSpan,
	type RichTextBaseSnapshot,
	type RichTextPrevRemap,
	type RichTextCompactActionOperation,
	type RichTextCompactAddMarkTuple,
	type RichTextCompactDeleteTuple,
	type RichTextCompactInsertTuple,
	type RichTextCompactRemoveMarkTuple,
	type RichTextCompactReplaceRangeTuple,
	type RichTextCompactTupleOperation,
	type RichTextDeleteOperation,
	type RichTextDeleteTarget,
	type RichTextEditOperation,
	type RichTextInsertOperation,
	type RichTextItemId,
	type RichTextMarkAttrs,
	type RichTextMarkType,
	type RichTextOpId,
	type RichTextOperation,
	type RichTextRemoveMarkOperation,
	type RichTextReplaceRangeOperation,
	type RichTextState,
	type RichTextWireOperation,
	type YataRun,
} from "./types.js";
import {
	buildCompactAddMarkOp,
	buildCompactDeleteOp,
	buildCompactInsertOp,
	buildCompactRemoveMarkOp,
	buildCompactReplaceRangeOp,
	decodeCompactRichTextOp,
	encodeCompactRichTextActionOp,
	encodeCompactRichTextOp,
	isCompactRichTextOperation,
} from "./compact-ops.js";
import { markProvedRichTextOp } from "./internal-proved-ops.js";
import {
	applyRichTextOperation,
	assertValidAuthor,
	assertValidUnicodeString,
	buildAddMarkOp,
	buildDeleteOp,
	buildInsertOp,
	buildRemoveMarkOp,
	buildReplaceRangeOp,
	compactRichTextEpoch,
	compareOpId,
	createRichTextState,
	getRichTextTombstoneCount,
	getRichTextVisibleLength,
	getRichTextVisibleText,
	rebaseDisplacedRichTextOp,
	resolveRichTextMarks,
} from "./yata-peritext.js";

const MARK_TYPE_SET: ReadonlySet<string> = new Set(RICHTEXT_MARK_TYPES);
const EXPAND_SET: ReadonlySet<string> = new Set(["after", "before", "both", "none"]);
const HEX64 = /^[0-9a-f]{64}$/u;
// Sized from RICHTEXT_LIMITS for worst-case replaceRange ops (maxInsertLength UTF-8 text + maxRuns fragmented delete targets).
const RETRY_LIMITS = Object.freeze({
	maxBytes:
		RICHTEXT_LIMITS.maxInsertLength * 3 + RICHTEXT_LIMITS.maxRuns * (RICHTEXT_LIMITS.maxAuthorLength + 40) + 65_536,
	maxDepth: 10,
	maxItems: RICHTEXT_LIMITS.maxRuns * 12 + 65_536,
});

/** WeakMap of already-captured deep-frozen `RichTextState` objects for O(1) continuation reuse. */
const provedRichTextStates = new WeakSet<RichTextState>();

function captureRecord(
	value: unknown,
	requiredKeys: readonly string[],
	optionalKeys: readonly string[] = []
): Record<string, unknown> {
	if (value === null || typeof value !== "object" || Array.isArray(value)) {
		throw new TypeError("invalid rich-text record");
	}
	const proto = Object.getPrototypeOf(value) as object | null;
	if (proto !== null && proto !== Object.prototype) {
		throw new TypeError("invalid rich-text record prototype");
	}
	const own = Reflect.ownKeys(value);
	const out: Record<string, unknown> = {};
	let reqCount = 0;
	for (const key of own) {
		if (typeof key !== "string") throw new TypeError("symbol keys refused in rich-text record");
		const isReq = requiredKeys.includes(key);
		const isOpt = !isReq && optionalKeys.includes(key);
		if (!isReq && !isOpt) throw new TypeError(`unexpected rich-text field: ${key}`);
		const desc = Object.getOwnPropertyDescriptor(value, key);
		if (desc === undefined || desc.enumerable !== true || !("value" in desc)) {
			throw new TypeError(`rich-text accessor refused on field: ${key}`);
		}
		if (isReq) reqCount += 1;
		out[key] = desc.value;
	}
	if (reqCount !== requiredKeys.length) throw new TypeError("missing required rich-text fields");
	return out;
}

function captureDenseArray(value: unknown, exactLength?: number): readonly unknown[] {
	if (!Array.isArray(value) || Object.getPrototypeOf(value) !== Array.prototype) {
		throw new TypeError("invalid rich-text array");
	}
	const lenDesc = Object.getOwnPropertyDescriptor(value, "length");
	if (lenDesc === undefined || typeof lenDesc.value !== "number") throw new TypeError("invalid rich-text array length");
	const len = lenDesc.value;
	if (exactLength !== undefined && len !== exactLength) throw new TypeError("rich-text tuple length mismatch");
	if (Reflect.ownKeys(value).length !== len + 1) throw new TypeError("sparse or extra-key rich-text array refused");
	const out: unknown[] = new Array(len);
	for (let i = 0; i < len; i += 1) {
		const desc = Object.getOwnPropertyDescriptor(value, String(i));
		if (desc === undefined || !("value" in desc)) throw new TypeError("rich-text array accessor refused");
		out[i] = desc.value;
	}
	return out;
}

function captureInt(value: unknown, min = 0, max = Number.MAX_SAFE_INTEGER): number {
	if (typeof value !== "number" || !Number.isSafeInteger(value) || value < min || value > max) {
		throw new TypeError("invalid rich-text integer");
	}
	return Object.is(value, -0) ? 0 : value;
}

function captureItemId(value: unknown, allowEmptyAuthor: boolean): RichTextItemId {
	const tuple = captureDenseArray(value, 2);
	const author = tuple[0];
	if (typeof author !== "string") {
		throw new TypeError("invalid rich-text item author");
	}
	assertValidAuthor(author, allowEmptyAuthor);
	const seq = captureInt(tuple[1], 0);
	return Object.freeze([author, seq] as const);
}

function captureNullableItemId(value: unknown): RichTextItemId | null {
	if (value === null) return null;
	return captureItemId(value, true);
}

function captureOpId(value: unknown): RichTextOpId {
	const tuple = captureDenseArray(value, 3);
	const lamport = captureInt(tuple[0], 0);
	const author = tuple[1];
	if (typeof author !== "string") {
		throw new TypeError("invalid rich-text opId author");
	}
	assertValidAuthor(author, false);
	const seq = captureInt(tuple[2], 0);
	return Object.freeze([lamport, author, seq] as const);
}

function captureMarkType(value: unknown): RichTextMarkType {
	if (typeof value !== "string" || !MARK_TYPE_SET.has(value)) {
		throw new TypeError("invalid rich-text markType");
	}
	return value as RichTextMarkType;
}

function captureAttrs(
	markType: RichTextMarkType,
	value: unknown,
	requireParameterized = false
): RichTextMarkAttrs | undefined {
	if (value === undefined) {
		if (requireParameterized && markType === "link") throw new TypeError("link mark requires non-empty href");
		if (requireParameterized && markType === "comment")
			throw new TypeError("comment mark requires non-empty commentId");
		return undefined;
	}
	if (markType === "link") {
		const rec = captureRecord(value, ["href"]);
		const href = rec.href;
		if (typeof href !== "string" || href.length === 0) throw new TypeError("invalid link href");
		assertValidUnicodeString(href, "link href", RICHTEXT_LIMITS.maxAttrLength);
		return Object.freeze({ href });
	}
	if (markType === "comment") {
		const rec = captureRecord(value, ["commentId"]);
		const commentId = rec.commentId;
		if (typeof commentId !== "string" || commentId.length === 0) throw new TypeError("invalid commentId");
		assertValidUnicodeString(commentId, "commentId", RICHTEXT_LIMITS.maxAttrLength);
		return Object.freeze({ commentId });
	}
	throw new TypeError(`markType ${markType} does not accept attrs`);
}

function captureAnchor(value: unknown): PeritextAnchor {
	const rec = captureRecord(value, ["side", "itemId"]);
	const side = rec.side;
	if (side === "start" || side === "end") {
		if (rec.itemId !== null) throw new TypeError("boundary anchor itemId must be null");
		return Object.freeze({ side, itemId: null });
	}
	if (side === "before" || side === "after") {
		return Object.freeze({ side, itemId: captureItemId(rec.itemId, true) });
	}
	throw new TypeError("invalid Peritext anchor side");
}

function captureDeleteTargets(value: unknown): readonly RichTextDeleteTarget[] {
	const arr = captureDenseArray(value);
	if (arr.length > RICHTEXT_LIMITS.maxRuns) throw new TypeError("rich-text deleteTargets limit exceeded");
	const out: RichTextDeleteTarget[] = new Array(arr.length);
	for (let i = 0; i < arr.length; i += 1) {
		const tuple = captureDenseArray(arr[i], 3);
		const author = tuple[0];
		if (typeof author !== "string") {
			throw new TypeError("invalid delete target author");
		}
		assertValidAuthor(author, true);
		const startSeq = captureInt(tuple[1], 0);
		const len = captureInt(tuple[2], 1, RICHTEXT_LIMITS.maxTotalRunChars);
		out[i] = Object.freeze([author, startSeq, len] as const);
	}
	return Object.freeze(out);
}

/** Strictly capture and deep-freeze an untrusted `RichTextState`. */
export function captureRichTextState(value: unknown): RichTextState {
	if (value !== null && typeof value === "object" && provedRichTextStates.has(value as RichTextState)) {
		return value as RichTextState;
	}
	const rec = captureRecord(value, ["version", "epoch", "base", "runs", "markOps", "maxLamport"]);
	if (rec.version !== 1) throw new TypeError("unsupported rich-text state version");
	const epoch = captureInt(rec.epoch, 0);
	const maxLamport = captureInt(rec.maxLamport, 0);

	const baseRec = captureRecord(rec.base, ["epoch", "text", "marks"], ["boundaryMarks", "prevBaseRemap"]);
	const baseEpoch = captureInt(baseRec.epoch, 0);
	if (baseEpoch !== epoch) throw new TypeError("rich-text base epoch mismatch");
	const baseText = assertValidUnicodeString(baseRec.text as string, "base text", RICHTEXT_LIMITS.maxTotalRunChars);
	let prevBaseRemap: RichTextPrevRemap | undefined;
	if (baseRec.prevBaseRemap !== undefined) {
		if (baseEpoch === 0) throw new TypeError("rich-text prevBaseRemap invalid at epoch 0");
		const remapRec = captureRecord(baseRec.prevBaseRemap, ["authors", "spans"]);
		const rawAuthors = captureDenseArray(remapRec.authors);
		if (rawAuthors.length > RICHTEXT_LIMITS.maxRuns)
			throw new TypeError("rich-text prevBaseRemap authors limit exceeded");
		const authors: string[] = new Array(rawAuthors.length);
		for (let i = 0; i < rawAuthors.length; i += 1) {
			const a = rawAuthors[i];
			if (typeof a !== "string") throw new TypeError("invalid rich-text prevBaseRemap author");
			assertValidAuthor(a, true);
			authors[i] = a;
		}
		const rawSpans = captureDenseArray(remapRec.spans);
		if (rawSpans.length > RICHTEXT_LIMITS.maxRuns) throw new TypeError("rich-text prevBaseRemap spans limit exceeded");
		const parsedSpans: RichTextBaseRemapSpan[] = new Array(rawSpans.length);
		let prevNewEnd = 0;
		for (let i = 0; i < rawSpans.length; i += 1) {
			const tuple = captureDenseArray(rawSpans[i], 4);
			const authorIdx = captureInt(tuple[0], 0, authors.length - 1);
			const oldStart = captureInt(tuple[1], 0);
			const newStart = captureInt(tuple[2], prevNewEnd, baseText.length);
			const len = captureInt(tuple[3], 1, baseText.length - newStart);
			prevNewEnd = newStart + len;
			parsedSpans[i] = Object.freeze([authorIdx, oldStart, newStart, len] as const);
		}
		prevBaseRemap = Object.freeze({
			authors: Object.freeze(authors),
			spans: Object.freeze(parsedSpans),
		});
	}
	const rawMarks = captureDenseArray(baseRec.marks);
	const marks: CompactedMarkSpan[] = new Array(rawMarks.length);
	let totalMarkAttrChars = 0;
	for (let i = 0; i < rawMarks.length; i += 1) {
		const mRec = captureRecord(rawMarks[i], ["start", "end", "markType"], ["attrs", "expand", "order"]);
		const start = captureInt(mRec.start, 0, baseText.length);
		const end = captureInt(mRec.end, 0, baseText.length);
		if (start >= end) throw new TypeError("invalid compacted mark span bounds");
		const markType = captureMarkType(mRec.markType);
		const attrs = captureAttrs(markType, mRec.attrs, true);
		if (attrs !== undefined) {
			totalMarkAttrChars += (attrs.href?.length ?? 0) + (attrs.commentId?.length ?? 0);
		}
		const expand = mRec.expand;
		if (expand !== undefined && (typeof expand !== "string" || !EXPAND_SET.has(expand))) {
			throw new TypeError("invalid compacted mark expand policy");
		}
		const order = mRec.order === undefined ? undefined : captureInt(mRec.order, 0, rawMarks.length);
		marks[i] = Object.freeze({
			start,
			end,
			markType,
			...(attrs !== undefined ? { attrs } : {}),
			...(expand !== undefined ? { expand: expand as PeritextExpandPolicy } : {}),
			...(order !== undefined ? { order } : {}),
		});
	}
	let boundaryMarks: readonly CompactedBoundaryMark[] | undefined;
	if (baseRec.boundaryMarks !== undefined) {
		const rawBm = captureDenseArray(baseRec.boundaryMarks);
		const maxBoundaryMarks = (baseText.length + 1) * RICHTEXT_MARK_TYPES.length;
		if (rawBm.length > maxBoundaryMarks) throw new TypeError("rich-text boundaryMarks limit exceeded");
		const parsedBm: CompactedBoundaryMark[] = new Array(rawBm.length);
		for (let i = 0; i < rawBm.length; i += 1) {
			const bRec = captureRecord(rawBm[i], ["pos", "markType"], ["attrs", "remove"]);
			const pos = captureInt(bRec.pos, 0, baseText.length);
			const markType = captureMarkType(bRec.markType);
			const remove = bRec.remove;
			if (remove !== undefined && remove !== true) {
				throw new TypeError("invalid compacted boundary mark remove flag");
			}
			const attrs = captureAttrs(markType, bRec.attrs, remove !== true);
			if (remove === true && attrs !== undefined) {
				throw new TypeError("suppressed boundary mark cannot carry attrs");
			}
			if (attrs !== undefined) {
				totalMarkAttrChars += (attrs.href?.length ?? 0) + (attrs.commentId?.length ?? 0);
			}
			parsedBm[i] = Object.freeze({
				pos,
				markType,
				...(attrs !== undefined ? { attrs } : {}),
				...(remove === true ? { remove: true as const } : {}),
			});
		}
		boundaryMarks = Object.freeze(parsedBm);
	}
	const base: RichTextBaseSnapshot = Object.freeze({
		epoch: baseEpoch,
		text: baseText,
		marks: Object.freeze(marks),
		...(boundaryMarks !== undefined ? { boundaryMarks } : {}),
		...(prevBaseRemap !== undefined ? { prevBaseRemap } : {}),
	});

	const rawRuns = captureDenseArray(rec.runs);
	if (rawRuns.length > RICHTEXT_LIMITS.maxRuns) throw new TypeError("rich-text runs limit exceeded");
	const runs: YataRun[] = new Array(rawRuns.length);
	let totalRunChars = 0;
	for (let i = 0; i < rawRuns.length; i += 1) {
		const rRec = captureRecord(rawRuns[i], ["id", "len", "text", "originLeft", "originRight", "deleted"]);
		const id = captureItemId(rRec.id, true);
		const text = assertValidUnicodeString(rRec.text as string, "run text", RICHTEXT_LIMITS.maxTotalRunChars);
		const len = captureInt(rRec.len, 1, RICHTEXT_LIMITS.maxTotalRunChars);
		if (len !== text.length) throw new TypeError("rich-text run len mismatch");
		totalRunChars += len;
		if (typeof rRec.deleted !== "boolean") throw new TypeError("rich-text run deleted must be boolean");
		runs[i] = Object.freeze({
			id,
			len,
			text,
			originLeft: captureNullableItemId(rRec.originLeft),
			originRight: captureNullableItemId(rRec.originRight),
			deleted: rRec.deleted,
		});
	}
	if (totalRunChars > RICHTEXT_LIMITS.maxTotalRunChars) {
		throw new TypeError("rich-text maxTotalRunChars exceeded");
	}

	const rawMarkOps = captureDenseArray(rec.markOps);
	if (rawMarkOps.length > RICHTEXT_LIMITS.maxMarkOps) throw new TypeError("rich-text markOps limit exceeded");
	const markOps: PeritextMarkOp[] = new Array(rawMarkOps.length);
	for (let i = 0; i < rawMarkOps.length; i += 1) {
		const moRec = captureRecord(rawMarkOps[i], ["opId", "kind", "markType", "start", "end"], ["attrs"]);
		if (moRec.kind !== "addMark" && moRec.kind !== "removeMark") {
			throw new TypeError("invalid Peritext markOp kind");
		}
		const markType = captureMarkType(moRec.markType);
		const attrs = captureAttrs(markType, moRec.attrs, moRec.kind === "addMark");
		if (attrs !== undefined) {
			totalMarkAttrChars += (attrs.href?.length ?? 0) + (attrs.commentId?.length ?? 0);
		}
		const opId = captureOpId(moRec.opId);
		if (i > 0 && compareOpId(markOps[i - 1]!.opId, opId) >= 0) {
			throw new TypeError("rich-text markOps must be in strictly ascending unique opId order");
		}
		markOps[i] = Object.freeze({
			opId,
			kind: moRec.kind,
			markType,
			start: captureAnchor(moRec.start),
			end: captureAnchor(moRec.end),
			...(attrs !== undefined ? { attrs } : {}),
		});
	}
	if (totalMarkAttrChars > RICHTEXT_LIMITS.maxTotalMarkAttrChars) {
		throw new TypeError("rich-text maxTotalMarkAttrChars exceeded");
	}

	const captured: RichTextState = Object.freeze({
		version: 1 as const,
		epoch,
		base,
		runs: Object.freeze(runs),
		markOps: Object.freeze(markOps),
		maxLamport,
	});
	provedRichTextStates.add(captured);
	return captured;
}

/**
 * Strictly capture and deep-freeze an untrusted `RichTextWireOperation` (verbose v1 object,
 * compact tuple, or compact action envelope). Compact wire formats require `envelopeAuthor`
 * and strictly bind `opId[1]` and `itemId[0]` to it.
 */
export function captureRichTextOperation(
	value: unknown,
	envelopeAuthor?: string,
	options?: Readonly<{ authorPrevalidated?: boolean }>
): RichTextOperation {
	if (isCompactRichTextOperation(value)) {
		if (envelopeAuthor === undefined) {
			throw new TypeError("compact rich-text operation requires authenticated envelope author");
		}
		return decodeCompactRichTextOp(value, envelopeAuthor, options);
	}
	if (value === null || typeof value !== "object" || Array.isArray(value)) {
		throw new TypeError("invalid rich-text operation");
	}
	const actionDesc = Object.getOwnPropertyDescriptor(value, "action");
	if (actionDesc === undefined || !("value" in actionDesc) || typeof actionDesc.value !== "string") {
		throw new TypeError("invalid rich-text operation action");
	}
	switch (actionDesc.value) {
		case "compactEpoch": {
			captureRecord(value, ["action"]);
			return Object.freeze({ action: "compactEpoch" as const });
		}
		case "insert": {
			const rec = captureRecord(value, [
				"action",
				"opId",
				"itemId",
				"originLeft",
				"originRight",
				"text",
				"sourceEpoch",
				"fallbackOffset",
			]);
			const itemId = captureItemId(rec.itemId, false);
			const text = assertValidUnicodeString(rec.text as string, "insert text", RICHTEXT_LIMITS.maxInsertLength);
			if (itemId[1] > Number.MAX_SAFE_INTEGER - text.length) {
				throw new TypeError("rich-text item sequence range exceeds MAX_SAFE_INTEGER");
			}
			return markProvedRichTextOp(
				Object.freeze({
					action: "insert" as const,
					opId: captureOpId(rec.opId),
					itemId,
					originLeft: captureNullableItemId(rec.originLeft),
					originRight: captureNullableItemId(rec.originRight),
					text,
					sourceEpoch: captureInt(rec.sourceEpoch, 0),
					fallbackOffset: captureInt(rec.fallbackOffset, 0, RICHTEXT_LIMITS.maxTotalRunChars),
				}) as RichTextInsertOperation
			);
		}
		case "delete": {
			const rec = captureRecord(value, ["action", "opId", "targets", "sourceEpoch", "fallbackStart", "fallbackEnd"]);
			const fallbackStart = captureInt(rec.fallbackStart, 0, RICHTEXT_LIMITS.maxTotalRunChars);
			const fallbackEnd = captureInt(rec.fallbackEnd, fallbackStart, RICHTEXT_LIMITS.maxTotalRunChars);
			return markProvedRichTextOp(
				Object.freeze({
					action: "delete" as const,
					opId: captureOpId(rec.opId),
					targets: captureDeleteTargets(rec.targets),
					sourceEpoch: captureInt(rec.sourceEpoch, 0),
					fallbackStart,
					fallbackEnd,
				}) as RichTextDeleteOperation
			);
		}
		case "addMark": {
			const rec = captureRecord(
				value,
				["action", "opId", "markType", "start", "end", "sourceEpoch", "fallbackStart", "fallbackEnd"],
				["attrs", "expand", "coveredTargets"]
			);
			const markType = captureMarkType(rec.markType);
			const attrs = captureAttrs(markType, rec.attrs, true);
			const expand = rec.expand;
			if (expand !== undefined && (typeof expand !== "string" || !EXPAND_SET.has(expand))) {
				throw new TypeError("invalid Peritext expand policy");
			}
			const fallbackStart = captureInt(rec.fallbackStart, 0, RICHTEXT_LIMITS.maxTotalRunChars);
			const fallbackEnd = captureInt(rec.fallbackEnd, fallbackStart, RICHTEXT_LIMITS.maxTotalRunChars);
			const coveredTargets = rec.coveredTargets !== undefined ? captureDeleteTargets(rec.coveredTargets) : undefined;
			return markProvedRichTextOp(
				Object.freeze({
					action: "addMark" as const,
					opId: captureOpId(rec.opId),
					markType,
					start: captureAnchor(rec.start),
					end: captureAnchor(rec.end),
					...(attrs !== undefined ? { attrs } : {}),
					...(expand !== undefined ? { expand: expand as PeritextExpandPolicy } : {}),
					sourceEpoch: captureInt(rec.sourceEpoch, 0),
					fallbackStart,
					fallbackEnd,
					...(coveredTargets !== undefined ? { coveredTargets } : {}),
				}) as RichTextAddMarkOperation
			);
		}
		case "removeMark": {
			const rec = captureRecord(
				value,
				["action", "opId", "markType", "start", "end", "sourceEpoch", "fallbackStart", "fallbackEnd"],
				["attrs", "coveredTargets", "observedBoundaryDeletes"]
			);
			const markType = captureMarkType(rec.markType);
			const attrs = captureAttrs(markType, rec.attrs);
			const fallbackStart = captureInt(rec.fallbackStart, 0, RICHTEXT_LIMITS.maxTotalRunChars);
			const fallbackEnd = captureInt(rec.fallbackEnd, fallbackStart, RICHTEXT_LIMITS.maxTotalRunChars);
			const coveredTargets = rec.coveredTargets !== undefined ? captureDeleteTargets(rec.coveredTargets) : undefined;
			const observedBoundaryDeletes =
				rec.observedBoundaryDeletes !== undefined ? captureDeleteTargets(rec.observedBoundaryDeletes) : undefined;
			return markProvedRichTextOp(
				Object.freeze({
					action: "removeMark" as const,
					opId: captureOpId(rec.opId),
					markType,
					start: captureAnchor(rec.start),
					end: captureAnchor(rec.end),
					...(attrs !== undefined ? { attrs } : {}),
					sourceEpoch: captureInt(rec.sourceEpoch, 0),
					fallbackStart,
					fallbackEnd,
					...(coveredTargets !== undefined ? { coveredTargets } : {}),
					...(observedBoundaryDeletes !== undefined ? { observedBoundaryDeletes } : {}),
				}) as RichTextRemoveMarkOperation
			);
		}
		case "replaceRange": {
			const rec = captureRecord(
				value,
				["action", "opId", "deleteTargets", "sourceEpoch", "fallbackStart", "fallbackEnd"],
				["insert"]
			);
			const fallbackStart = captureInt(rec.fallbackStart, 0, RICHTEXT_LIMITS.maxTotalRunChars);
			const fallbackEnd = captureInt(rec.fallbackEnd, fallbackStart, RICHTEXT_LIMITS.maxTotalRunChars);
			let insertSpec:
				| Readonly<{
						itemId: RichTextItemId;
						originLeft: RichTextItemId | null;
						originRight: RichTextItemId | null;
						text: string;
				  }>
				| undefined;
			if (rec.insert !== undefined) {
				const iRec = captureRecord(rec.insert, ["itemId", "originLeft", "originRight", "text"]);
				const insertItemId = captureItemId(iRec.itemId, false);
				const insertText = assertValidUnicodeString(
					iRec.text as string,
					"replaceRange insert text",
					RICHTEXT_LIMITS.maxInsertLength
				);
				if (insertItemId[1] > Number.MAX_SAFE_INTEGER - insertText.length) {
					throw new TypeError("rich-text item sequence range exceeds MAX_SAFE_INTEGER");
				}
				insertSpec = Object.freeze({
					itemId: insertItemId,
					originLeft: captureNullableItemId(iRec.originLeft),
					originRight: captureNullableItemId(iRec.originRight),
					text: insertText,
				});
			}
			return markProvedRichTextOp(
				Object.freeze({
					action: "replaceRange" as const,
					opId: captureOpId(rec.opId),
					deleteTargets: captureDeleteTargets(rec.deleteTargets),
					...(insertSpec !== undefined ? { insert: insertSpec } : {}),
					sourceEpoch: captureInt(rec.sourceEpoch, 0),
					fallbackStart,
					fallbackEnd,
				}) as RichTextReplaceRangeOperation
			);
		}
		default:
			throw new TypeError(`unknown rich-text operation action: ${actionDesc.value}`);
	}
}

export interface RichTextReducerInput {
	readonly state: unknown;
	readonly operation: unknown;
	readonly executionContext?: Readonly<{ readonly author: string }>;
}

export interface RichTextReducerResult {
	readonly state: RichTextState;
	readonly output: unknown;
}

function captureExecutionContextAuthor(input: RichTextReducerInput): string | undefined {
	if (input === null || typeof input !== "object") return undefined;
	const ctxDesc = Object.getOwnPropertyDescriptor(input, "executionContext");
	if (ctxDesc === undefined) return undefined;
	if (!("value" in ctxDesc)) throw new TypeError("rich-text executionContext accessor refused");
	if (ctxDesc.value === undefined) return undefined;
	const ctxRec = captureRecord(ctxDesc.value, ["author"]);
	const author = ctxRec.author;
	if (typeof author !== "string") throw new TypeError("invalid rich-text executionContext author");
	return assertValidAuthor(author, false, false);
}

function assertOperationOwnedByEnvelope(operation: RichTextEditOperation, envelopeAuthor: string): void {
	const isOwned = (crdtAuthor: string): boolean =>
		crdtAuthor === envelopeAuthor || crdtAuthor.startsWith(`${envelopeAuthor}\u001fe`);
	if (!isOwned(operation.opId[1])) {
		throw new TypeError("rich-text operation opId author does not match authenticated writer");
	}
	if (operation.action === "insert" && !isOwned(operation.itemId[0])) {
		throw new TypeError("rich-text insert itemId author does not match authenticated writer");
	}
	if (operation.action === "replaceRange" && operation.insert !== undefined && !isOwned(operation.insert.itemId[0])) {
		throw new TypeError("rich-text replaceRange insert itemId author does not match authenticated writer");
	}
}

function runRichTextReducer(input: RichTextReducerInput): RichTextReducerResult {
	const state = captureRichTextState(input.state);
	const envelopeAuthor = captureExecutionContextAuthor(input);
	const op = captureRichTextOperation(input.operation, envelopeAuthor);
	if (op.action === "compactEpoch") {
		throw new TypeError("compactEpoch is reserved for authenticated epoch cuts, not active-epoch operations");
	}
	if (envelopeAuthor !== undefined) {
		assertOperationOwnedByEnvelope(op, envelopeAuthor);
	}
	const next = applyRichTextOperation(state, op);
	provedRichTextStates.add(next);
	return { state: next, output: op };
}

function passthroughReducer(input: RichTextReducerInput): RichTextReducerResult {
	const state = captureRichTextState(input.state);
	return { state, output: null };
}

function batchReducer(input: RichTextReducerInput): RichTextReducerResult {
	const opRec = captureRecord(input.operation, ["action", "batch"]);
	if (opRec.action !== "applicationBatch") throw new TypeError("invalid rich-text batch action");
	const batchRec = captureRecord(opRec.batch, ["entries", "version"]);
	if (batchRec.version !== 1) throw new TypeError("invalid rich-text batch version");
	const entries = captureDenseArray(batchRec.entries);
	if (entries.length < 2 || entries.length > 64) throw new TypeError("invalid rich-text batch size");
	let state = captureRichTextState(input.state);
	const envelopeAuthor = captureExecutionContextAuthor(input);
	let priorTime = -1;
	const outputs: unknown[] = [];
	for (const rawEntry of entries) {
		const entry = captureRecord(rawEntry, ["logicalTime", "operation"]);
		const logicalTime = captureInt(entry.logicalTime, 0);
		if (logicalTime <= priorTime) throw new TypeError("non-increasing batch logicalTime");
		priorTime = logicalTime;
		const op = captureRichTextOperation(entry.operation, envelopeAuthor);
		if (op.action === "compactEpoch") {
			throw new TypeError("compactEpoch is reserved for authenticated epoch cuts, not active-epoch batches");
		}
		if (envelopeAuthor !== undefined) {
			assertOperationOwnedByEnvelope(op, envelopeAuthor);
		}
		state = applyRichTextOperation(state, op);
		provedRichTextStates.add(state);
		outputs.push(op);
	}
	return { state, output: outputs };
}

const RICHTEXT_REDUCERS = Object.freeze({
	acl: passthroughReducer,
	addMark: runRichTextReducer,
	applicationBatch: batchReducer,
	causalJoin: passthroughReducer,
	delete: runRichTextReducer,
	insert: runRichTextReducer,
	migrationActivation: passthroughReducer,
	migrationRecord: passthroughReducer,
	removeMark: runRichTextReducer,
	replaceRange: runRichTextReducer,
});

/** Pure deterministic `v3-richtext.v1` blueprint under `ecmascript-2024-sync-shared-state-v1`. */
export const richTextBlueprint = Object.freeze({
	exportSchemaVersion: 1 as const,
	artifactId: RICHTEXT_ARTIFACT_ID,
	runtimeProfile: RICHTEXT_RUNTIME_PROFILE,
	reducers: RICHTEXT_REDUCERS,
});

/** Companion `v3-richtext.v1` blueprint under `ecmascript-2024-sync-v1` (identical reducer semantics). */
export const richTextSyncBlueprint = Object.freeze({
	exportSchemaVersion: 1 as const,
	artifactId: RICHTEXT_ARTIFACT_ID,
	runtimeProfile: RICHTEXT_SYNC_RUNTIME_PROFILE,
	reducers: RICHTEXT_REDUCERS,
});

export interface RichTextAcceptedOperation {
	readonly vertexDigest: string;
	readonly author: string;
	readonly epoch: number;
	readonly operationIndex: number;
	readonly operation: RichTextWireOperation;
}

export type RichTextRetryLedger = Map<string, Uint8Array>;

export interface RichTextProjectionInput {
	readonly epoch: number;
	readonly operations: readonly RichTextAcceptedOperation[];
	readonly base?: Readonly<{ epoch: number; state: unknown }>;
	readonly retries?: RichTextRetryLedger;
}

export interface RichTextContinuationInput {
	readonly epoch: number;
	readonly state: RichTextState;
	readonly operations: readonly RichTextAcceptedOperation[];
	readonly retries: RichTextRetryLedger;
}

export interface V3RichTextDescriptor {
	readonly artifactId: typeof RICHTEXT_ARTIFACT_ID;
	readonly runtimeProfile: typeof RICHTEXT_RUNTIME_PROFILE;
	readonly initialState: RichTextState;
	readonly batchableOperationActions: readonly ["addMark", "delete", "insert", "removeMark", "replaceRange"];
	readonly displacementPolicies: Readonly<{
		insert: "rebase";
		delete: "rebase";
		addMark: "rebase";
		removeMark: "rebase";
		replaceRange: "rebase";
	}>;
	canonicalStateBytes(state: unknown): Uint8Array;
	restoreState(bytes: Uint8Array): RichTextState;
	projectAcceptedOperations(input: RichTextProjectionInput): RichTextState;
	continueAcceptedOperations(input: RichTextContinuationInput): RichTextState;
	compactEpoch(state: RichTextState): RichTextState;
	rebaseDisplacedOperation(
		targetState: RichTextState,
		displacedOp: RichTextEditOperation
	): RichTextEditOperation | null;
	getVisibleText(state: RichTextState): string;
	getVisibleLength(state: RichTextState): number;
	getMarks(state: RichTextState): readonly CompactedMarkSpan[];
	getTombstoneCount(state: RichTextState): number;
	createInsertOp(
		state: RichTextState,
		author: string,
		seq: number,
		offset: number,
		text: string
	): RichTextInsertOperation;
	createDeleteOp(
		state: RichTextState,
		author: string,
		seq: number,
		start: number,
		end: number
	): RichTextDeleteOperation;
	createAddMarkOp(
		state: RichTextState,
		author: string,
		seq: number,
		start: number,
		end: number,
		markType: RichTextMarkType,
		attrs?: RichTextMarkAttrs,
		expand?: PeritextExpandPolicy
	): RichTextAddMarkOperation;
	createRemoveMarkOp(
		state: RichTextState,
		author: string,
		seq: number,
		start: number,
		end: number,
		markType: RichTextMarkType,
		attrs?: RichTextMarkAttrs
	): RichTextRemoveMarkOperation;
	createReplaceRangeOp(
		state: RichTextState,
		author: string,
		seq: number,
		start: number,
		end: number,
		insertText: string
	): RichTextReplaceRangeOperation;
	encodeCompactOp(op: RichTextEditOperation, envelopeAuthor: string): RichTextCompactTupleOperation;
	encodeCompactActionOp(op: RichTextEditOperation, envelopeAuthor: string): RichTextCompactActionOperation;
	decodeCompactOp(raw: unknown, envelopeAuthor: string): RichTextEditOperation;
	createCompactInsertOp(
		state: RichTextState,
		author: string,
		seq: number,
		offset: number,
		text: string
	): RichTextCompactInsertTuple;
	createCompactDeleteOp(
		state: RichTextState,
		author: string,
		seq: number,
		start: number,
		end: number
	): RichTextCompactDeleteTuple;
	createCompactAddMarkOp(
		state: RichTextState,
		author: string,
		seq: number,
		start: number,
		end: number,
		markType: RichTextMarkType,
		attrs?: RichTextMarkAttrs,
		expand?: PeritextExpandPolicy
	): RichTextCompactAddMarkTuple;
	createCompactRemoveMarkOp(
		state: RichTextState,
		author: string,
		seq: number,
		start: number,
		end: number,
		markType: RichTextMarkType,
		attrs?: RichTextMarkAttrs
	): RichTextCompactRemoveMarkTuple;
	createCompactReplaceRangeOp(
		state: RichTextState,
		author: string,
		seq: number,
		start: number,
		end: number,
		insertText: string
	): RichTextCompactReplaceRangeTuple;
}

/**
 * Create a pure `v3-richtext.v1` descriptor with canonical snapshot serialization,
 * incremental shared-state continuation, hard epoch compaction (0 tombstones), and displaced-edit rebase.
 */
export function createV3RichTextDescriptor(initialText = ""): V3RichTextDescriptor {
	const initialState = createRichTextState(initialText, 0);
	provedRichTextStates.add(initialState);

	const canonicalStateBytes = (value: unknown): Uint8Array => {
		const state = captureRichTextState(value);
		return encodeCanonical(state, RICHTEXT_SNAPSHOT_LIMITS);
	};

	const restoreState = (bytes: Uint8Array): RichTextState => {
		const state = captureRichTextState(decodeCanonical(bytes, RICHTEXT_SNAPSHOT_LIMITS));
		const exact = encodeCanonical(state, RICHTEXT_SNAPSHOT_LIMITS);
		if (exact.byteLength !== bytes.byteLength || !exact.every((b, idx) => b === bytes[idx])) {
			throw new TypeError("rich-text snapshot is not canonical");
		}
		return state;
	};

	const retryFingerprintBytes = (author: string, operation: RichTextEditOperation): Uint8Array => {
		// Derive retry fingerprint strictly from the already-captured deep-frozen `operation` (zero Proxy TOCTOU!).
		// Uses canonical compact tuple encoding when representable (~4x-6x smaller & faster, and consistent across verbose/compact retries).
		const canUseCompact =
			(operation.action !== "insert" ||
				(operation.itemId[0] === operation.opId[1] && operation.itemId[1] === operation.opId[2])) &&
			(operation.action !== "replaceRange" ||
				operation.insert === undefined ||
				(operation.insert.itemId[0] === operation.opId[1] && operation.insert.itemId[1] === operation.opId[2]));
		if (canUseCompact) {
			try {
				return encodeCanonical(
					[author, encodeCompactRichTextOp(operation, author, { authorPrevalidated: true })],
					RETRY_LIMITS
				);
			} catch {
				// Fall through to full verbose canonical fingerprint for non-compactable legacy edge cases.
			}
		}
		return encodeCanonical({ author, operation }, RETRY_LIMITS);
	};

	const applyOperations = (
		initial: RichTextState,
		epoch: number,
		operations: readonly RichTextAcceptedOperation[],
		seen: RichTextRetryLedger
	): RichTextState => {
		const opCount = operations.length;
		if (opCount === 0) return initial;
		let state = initial;
		// Fast single-op streaming path: avoids allocating a `staged` Map on every keystroke while preserving 100% atomicity!
		const staged = opCount > 1 ? new Map<string, Uint8Array>() : undefined;
		for (let i = 0; i < opCount; i += 1) {
			const row = operations[i]!;
			if (
				typeof row.vertexDigest !== "string" ||
				!HEX64.test(row.vertexDigest) ||
				typeof row.author !== "string" ||
				!HEX64.test(row.author) ||
				row.epoch !== epoch ||
				!Number.isSafeInteger(row.operationIndex) ||
				row.operationIndex < 0
			) {
				throw new TypeError("invalid authenticated rich-text operation identity");
			}
			const operation = captureRichTextOperation(row.operation, row.author, { authorPrevalidated: true });
			if (operation.action === "compactEpoch") {
				throw new TypeError("compactEpoch is reserved for authenticated epoch cuts, not active-epoch operations");
			}
			assertOperationOwnedByEnvelope(operation, row.author);
			const key = `${row.vertexDigest}:${row.operationIndex}`;
			const bytes = retryFingerprintBytes(row.author, operation);
			const prior = staged !== undefined ? (staged.get(key) ?? seen.get(key)) : seen.get(key);
			if (prior !== undefined) {
				if (prior.byteLength !== bytes.byteLength || !prior.every((b, idx) => b === bytes[idx])) {
					throw new TypeError("rich-text authenticated retry conflicts");
				}
				continue;
			}
			state = applyRichTextOperation(state, operation);
			provedRichTextStates.add(state);
			if (staged !== undefined) {
				staged.set(key, bytes);
			} else {
				seen.set(key, bytes);
			}
		}
		if (staged !== undefined) {
			for (const [key, bytes] of staged.entries()) {
				seen.set(key, bytes);
			}
		}
		return state;
	};

	const projectAcceptedOperations = (input: RichTextProjectionInput): RichTextState => {
		if (
			!Number.isSafeInteger(input.epoch) ||
			input.epoch < 0 ||
			(input.epoch === 0 ? input.base !== undefined : input.base?.epoch !== input.epoch - 1)
		) {
			throw new TypeError("rich-text snapshot/current epoch boundary differs");
		}
		let startState = input.base === undefined ? initialState : captureRichTextState(input.base.state);
		// Hard epoch cut at epoch boundary: if starting a new epoch from a prior epoch's state, compact to 0 tombstones!
		if (input.base !== undefined && startState.epoch === input.epoch - 1) {
			startState = compactRichTextEpoch(startState);
			provedRichTextStates.add(startState);
		} else if (startState.epoch !== input.epoch) {
			throw new TypeError("rich-text base state epoch does not align with projection epoch");
		}
		const retries = input.retries ?? new Map<string, Uint8Array>();
		if (!(retries instanceof Map) || retries.size !== 0) {
			throw new TypeError("rich-text retry ledger must start empty");
		}
		return applyOperations(startState, input.epoch, input.operations, retries);
	};

	const continueAcceptedOperations = (input: RichTextContinuationInput): RichTextState => {
		if (!Number.isSafeInteger(input.epoch) || input.epoch < 0) {
			throw new TypeError("rich-text continuation epoch differs");
		}
		if (!(input.retries instanceof Map)) throw new TypeError("rich-text retry ledger is invalid");
		const state = captureRichTextState(input.state);
		if (state.epoch !== input.epoch) throw new TypeError("rich-text continuation state epoch differs");
		return applyOperations(state, input.epoch, input.operations, input.retries);
	};

	const compactEpoch = (state: RichTextState): RichTextState => {
		const compacted = compactRichTextEpoch(captureRichTextState(state));
		provedRichTextStates.add(compacted);
		return compacted;
	};

	return Object.freeze({
		artifactId: RICHTEXT_ARTIFACT_ID,
		runtimeProfile: RICHTEXT_RUNTIME_PROFILE,
		initialState,
		batchableOperationActions: Object.freeze(["addMark", "delete", "insert", "removeMark", "replaceRange"] as const),
		displacementPolicies: Object.freeze({
			insert: "rebase" as const,
			delete: "rebase" as const,
			addMark: "rebase" as const,
			removeMark: "rebase" as const,
			replaceRange: "rebase" as const,
		}),
		canonicalStateBytes,
		restoreState,
		projectAcceptedOperations,
		continueAcceptedOperations,
		compactEpoch,
		rebaseDisplacedOperation: rebaseDisplacedRichTextOp,
		getVisibleText: getRichTextVisibleText,
		getVisibleLength: getRichTextVisibleLength,
		getMarks: resolveRichTextMarks,
		getTombstoneCount: getRichTextTombstoneCount,
		createInsertOp: buildInsertOp,
		createDeleteOp: buildDeleteOp,
		createAddMarkOp: buildAddMarkOp,
		createRemoveMarkOp: buildRemoveMarkOp,
		createReplaceRangeOp: buildReplaceRangeOp,
		encodeCompactOp: encodeCompactRichTextOp,
		encodeCompactActionOp: encodeCompactRichTextActionOp,
		decodeCompactOp: decodeCompactRichTextOp,
		createCompactInsertOp: buildCompactInsertOp,
		createCompactDeleteOp: buildCompactDeleteOp,
		createCompactAddMarkOp: buildCompactAddMarkOp,
		createCompactRemoveMarkOp: buildCompactRemoveMarkOp,
		createCompactReplaceRangeOp: buildCompactReplaceRangeOp,
	});
}
