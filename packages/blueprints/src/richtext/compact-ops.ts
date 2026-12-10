import {
	PERITEXT_DEFAULT_EXPAND,
	type PeritextAnchor,
	type PeritextExpandPolicy,
	RICHTEXT_COMPACT_OP_CODES,
	RICHTEXT_LIMITS,
	RICHTEXT_MARK_TYPES,
	type RichTextAddMarkOperation,
	type RichTextCompactActionOperation,
	type RichTextCompactAddMarkTuple,
	type RichTextCompactAnchorRef,
	type RichTextCompactDeleteTuple,
	type RichTextCompactEpochRef,
	type RichTextCompactInsertTuple,
	type RichTextCompactItemRef,
	type RichTextCompactRemoveMarkTuple,
	type RichTextCompactReplaceRangeTuple,
	type RichTextCompactTargetRef,
	type RichTextCompactTupleOperation,
	type RichTextDeleteOperation,
	type RichTextDeleteTarget,
	type RichTextEditOperation,
	type RichTextInsertOperation,
	type RichTextItemId,
	type RichTextMarkAttrs,
	type RichTextMarkType,
	type RichTextRemoveMarkOperation,
	type RichTextReplaceRangeOperation,
	type RichTextState,
} from "./types.js";
import { markProvedRichTextOp } from "./internal-proved-ops.js";
import {
	assertValidAuthor,
	assertValidUnicodeString,
	buildAddMarkOp,
	buildDeleteOp,
	buildRemoveMarkOp,
	buildReplaceRangeOp,
	getAlignedInsertContextAtOffset,
	nextSafeRichTextLamport,
	utf8ByteLength,
} from "./yata-peritext.js";

const EXPAND_POLICIES: readonly PeritextExpandPolicy[] = Object.freeze(["after", "before", "both", "none"] as const);
const EXPAND_CODE_BY_POLICY: Readonly<Record<PeritextExpandPolicy, number>> = Object.freeze({
	after: 0,
	before: 1,
	both: 2,
	none: 3,
});
const MARK_CODE_BY_TYPE: Readonly<Record<RichTextMarkType, number>> = Object.freeze({
	bold: 0,
	italic: 1,
	underline: 2,
	strike: 3,
	code: 4,
	link: 5,
	comment: 6,
});
const ACTION_BY_OP_CODE = Object.freeze(["insert", "delete", "addMark", "removeMark", "replaceRange"] as const);
const OP_CODE_BY_ACTION: Readonly<Record<string, number>> = Object.freeze({
	insert: 0,
	delete: 1,
	addMark: 2,
	removeMark: 3,
	replaceRange: 4,
});

const DISPLACED_AUTHOR_SEP = "\u001f";
const DISPLACED_EPOCH_TAG_RE = /^e(?:0|[1-9][0-9]*)$/u;
const MAX_BASE_SEQ = Number.MAX_SAFE_INTEGER - 1;

function captureDenseArray(value: unknown, exactLength?: number): readonly unknown[] {
	if (!Array.isArray(value) || Object.getPrototypeOf(value) !== Array.prototype) {
		throw new TypeError("invalid compact rich-text array");
	}
	const lenDesc = Object.getOwnPropertyDescriptor(value, "length");
	if (lenDesc === undefined || typeof lenDesc.value !== "number") {
		throw new TypeError("invalid compact rich-text array length");
	}
	const len = lenDesc.value;
	if (exactLength !== undefined && len !== exactLength) {
		throw new TypeError("compact rich-text tuple length mismatch");
	}
	if (Reflect.ownKeys(value).length !== len + 1) {
		throw new TypeError("sparse or extra-key compact rich-text array refused");
	}
	const out: unknown[] = new Array(len);
	for (let i = 0; i < len; i += 1) {
		const desc = Object.getOwnPropertyDescriptor(value, i);
		if (desc === undefined || !("value" in desc)) {
			throw new TypeError("compact rich-text array accessor refused");
		}
		out[i] = desc.value;
	}
	return out;
}

function captureInt(value: unknown, min = 0, max = Number.MAX_SAFE_INTEGER): number {
	if (typeof value !== "number" || !Number.isSafeInteger(value) || value < min || value > max) {
		throw new TypeError("invalid compact rich-text integer");
	}
	return Object.is(value, -0) ? 0 : value;
}

function captureSignedSafeInt(value: unknown): number {
	if (typeof value !== "number" || !Number.isSafeInteger(value)) {
		throw new TypeError("invalid compact rich-text signed integer");
	}
	return Object.is(value, -0) ? 0 : value;
}

function encodeEpochAndResolveEffectiveAuthor(
	opAuthor: string,
	sourceEpoch: number,
	envelopeAuthor: string
): Readonly<{ epochRef: RichTextCompactEpochRef; effectiveAuthor: string }> {
	if (!Number.isSafeInteger(sourceEpoch) || sourceEpoch < 0) {
		throw new TypeError("invalid rich-text sourceEpoch");
	}
	const cleanEpoch = Object.is(sourceEpoch, -0) ? 0 : sourceEpoch;
	if (opAuthor === envelopeAuthor) {
		return { epochRef: cleanEpoch, effectiveAuthor: envelopeAuthor };
	}
	const prefix = `${envelopeAuthor}${DISPLACED_AUTHOR_SEP}`;
	if (!opAuthor.startsWith(prefix)) {
		throw new TypeError("rich-text operation author does not match authenticated envelope author");
	}
	const tag = opAuthor.slice(prefix.length);
	if (!DISPLACED_EPOCH_TAG_RE.test(tag)) {
		throw new TypeError("invalid displaced rich-text author namespace");
	}
	const origEpoch = Number(tag.slice(1));
	if (!Number.isSafeInteger(origEpoch) || origEpoch < 0 || origEpoch >= cleanEpoch) {
		throw new TypeError("displaced rich-text author epoch must be strictly less than sourceEpoch");
	}
	return {
		epochRef: Object.freeze([cleanEpoch, origEpoch] as const),
		effectiveAuthor: opAuthor,
	};
}

function decodeEpochAndBindAuthor(
	rawEpochRef: unknown,
	envelopeAuthor: string
): Readonly<{ sourceEpoch: number; effectiveAuthor: string }> {
	if (typeof rawEpochRef === "number") {
		const sourceEpoch = captureInt(rawEpochRef, 0);
		return { sourceEpoch, effectiveAuthor: envelopeAuthor };
	}
	const tuple = captureDenseArray(rawEpochRef, 2);
	const targetEpoch = captureInt(tuple[0], 1);
	const origEpoch = captureInt(tuple[1], 0, targetEpoch - 1);
	const effectiveAuthor = `${envelopeAuthor}${DISPLACED_AUTHOR_SEP}e${origEpoch}`;
	if (utf8ByteLength(effectiveAuthor) > RICHTEXT_LIMITS.maxAuthorLength) {
		throw new TypeError("displaced rich-text author exceeds maxAuthorLength");
	}
	return { sourceEpoch: targetEpoch, effectiveAuthor };
}

function encodeCompactItemRef(id: RichTextItemId | null, effectiveAuthor: string): RichTextCompactItemRef {
	if (id === null) return null;
	const author = id[0];
	const seq = captureInt(id[1], 0);
	if (author === "") {
		if (seq > MAX_BASE_SEQ) throw new TypeError("compact base item seq overflow");
		return -(seq + 1);
	}
	if (author === effectiveAuthor) {
		return seq;
	}
	assertValidAuthor(author, false, true);
	return Object.freeze([author, seq] as const);
}

function decodeCompactItemRef(
	raw: unknown,
	effectiveAuthor: string,
	allowNull: true
): RichTextItemId | null;
function decodeCompactItemRef(
	raw: unknown,
	effectiveAuthor: string,
	allowNull: false
): RichTextItemId;
function decodeCompactItemRef(
	raw: unknown,
	effectiveAuthor: string,
	allowNull: boolean
): RichTextItemId | null {
	if (raw === null) {
		if (!allowNull) throw new TypeError("compact rich-text itemRef cannot be null");
		return null;
	}
	if (typeof raw === "number") {
		const n = captureSignedSafeInt(raw);
		if (n >= 0) {
			return Object.freeze([effectiveAuthor, n] as const);
		}
		const baseSeq = -n - 1;
		if (!Number.isSafeInteger(baseSeq) || baseSeq < 0) {
			throw new TypeError("invalid compact base itemRef");
		}
		return Object.freeze(["", baseSeq] as const);
	}
	const tuple = captureDenseArray(raw, 2);
	const otherAuthor = tuple[0];
	if (typeof otherAuthor !== "string" || otherAuthor.length === 0 || otherAuthor === effectiveAuthor) {
		throw new TypeError("non-canonical or invalid compact foreign itemRef author");
	}
	assertValidAuthor(otherAuthor, false, true);
	const seq = captureInt(tuple[1], 0);
	return Object.freeze([otherAuthor, seq] as const);
}

function encodeCompactTargetRef(target: RichTextDeleteTarget, effectiveAuthor: string): RichTextCompactTargetRef {
	const [author, rawStart, rawLen] = target;
	const startSeq = captureInt(rawStart, 0);
	const len = captureInt(rawLen, 1, RICHTEXT_LIMITS.maxTotalRunChars);
	if (author === "") {
		if (startSeq > MAX_BASE_SEQ) throw new TypeError("compact base target seq overflow");
		const neg = -(startSeq + 1);
		return len === 1 ? neg : Object.freeze([neg, len] as const);
	}
	if (author === effectiveAuthor) {
		return len === 1 ? startSeq : Object.freeze([startSeq, len] as const);
	}
	assertValidAuthor(author, false, true);
	return Object.freeze([author, startSeq, len] as const);
}

function decodeCompactTargetRef(raw: unknown, effectiveAuthor: string): RichTextDeleteTarget {
	if (typeof raw === "number") {
		const n = captureSignedSafeInt(raw);
		if (n >= 0) {
			return Object.freeze([effectiveAuthor, n, 1] as const);
		}
		const baseSeq = -n - 1;
		if (!Number.isSafeInteger(baseSeq) || baseSeq < 0) {
			throw new TypeError("invalid compact base targetRef");
		}
		return Object.freeze(["", baseSeq, 1] as const);
	}
	const tuple = captureDenseArray(raw);
	if (tuple.length === 2) {
		const n = captureSignedSafeInt(tuple[0]);
		const len = captureInt(tuple[1], 2, RICHTEXT_LIMITS.maxTotalRunChars);
		if (n >= 0) {
			return Object.freeze([effectiveAuthor, n, len] as const);
		}
		const baseSeq = -n - 1;
		if (!Number.isSafeInteger(baseSeq) || baseSeq < 0) {
			throw new TypeError("invalid compact base targetRef");
		}
		return Object.freeze(["", baseSeq, len] as const);
	}
	if (tuple.length === 3) {
		const otherAuthor = tuple[0];
		if (typeof otherAuthor !== "string" || otherAuthor.length === 0 || otherAuthor === effectiveAuthor) {
			throw new TypeError("non-canonical or invalid compact foreign targetRef author");
		}
		assertValidAuthor(otherAuthor, false, true);
		const startSeq = captureInt(tuple[1], 0);
		const len = captureInt(tuple[2], 1, RICHTEXT_LIMITS.maxTotalRunChars);
		return Object.freeze([otherAuthor, startSeq, len] as const);
	}
	throw new TypeError("invalid compact rich-text targetRef tuple length");
}

function encodeCompactTargets(
	targets: readonly RichTextDeleteTarget[],
	effectiveAuthor: string
): readonly RichTextCompactTargetRef[] {
	if (targets.length > RICHTEXT_LIMITS.maxRuns) {
		throw new TypeError("rich-text targets limit exceeded");
	}
	const out: RichTextCompactTargetRef[] = new Array(targets.length);
	for (let i = 0; i < targets.length; i += 1) {
		out[i] = encodeCompactTargetRef(targets[i]!, effectiveAuthor);
	}
	return Object.freeze(out);
}

function decodeCompactTargets(raw: unknown, effectiveAuthor: string): readonly RichTextDeleteTarget[] {
	const arr = captureDenseArray(raw);
	if (arr.length > RICHTEXT_LIMITS.maxRuns) {
		throw new TypeError("compact rich-text targets limit exceeded");
	}
	const out: RichTextDeleteTarget[] = new Array(arr.length);
	for (let i = 0; i < arr.length; i += 1) {
		out[i] = decodeCompactTargetRef(arr[i], effectiveAuthor);
	}
	return Object.freeze(out);
}

function encodeCompactAnchorRef(anchor: PeritextAnchor, effectiveAuthor: string): RichTextCompactAnchorRef {
	if (anchor.side === "start") {
		if (anchor.itemId !== null) throw new TypeError("boundary anchor itemId must be null");
		return 0;
	}
	if (anchor.side === "end") {
		if (anchor.itemId !== null) throw new TypeError("boundary anchor itemId must be null");
		return 1;
	}
	if (anchor.itemId === null) throw new TypeError("character anchor requires itemId");
	const itemRef = encodeCompactItemRef(anchor.itemId, effectiveAuthor);
	if (itemRef === null) throw new TypeError("character anchor requires itemId");
	return Object.freeze([anchor.side === "before" ? 0 : 1, itemRef] as const);
}

function decodeCompactAnchorRef(raw: unknown, effectiveAuthor: string): PeritextAnchor {
	if (raw === 0) return Object.freeze({ side: "start" as const, itemId: null });
	if (raw === 1) return Object.freeze({ side: "end" as const, itemId: null });
	const tuple = captureDenseArray(raw, 2);
	const sideCode = captureInt(tuple[0], 0, 1);
	const itemId = decodeCompactItemRef(tuple[1], effectiveAuthor, false);
	return Object.freeze({
		side: sideCode === 0 ? ("before" as const) : ("after" as const),
		itemId,
	});
}

function encodeMarkAttrsVal(
	markType: RichTextMarkType,
	attrs: RichTextMarkAttrs | undefined,
	requireParameterized: boolean
): string | null {
	if (markType === "link") {
		if (attrs === undefined) {
			if (requireParameterized) throw new TypeError("link mark requires non-empty href");
			return null;
		}
		if (typeof attrs.href !== "string" || attrs.href.length === 0 || attrs.commentId !== undefined) {
			throw new TypeError("invalid link attrs");
		}
		assertValidUnicodeString(attrs.href, "link href", RICHTEXT_LIMITS.maxAttrLength);
		return attrs.href;
	}
	if (markType === "comment") {
		if (attrs === undefined) {
			if (requireParameterized) throw new TypeError("comment mark requires non-empty commentId");
			return null;
		}
		if (typeof attrs.commentId !== "string" || attrs.commentId.length === 0 || attrs.href !== undefined) {
			throw new TypeError("invalid comment attrs");
		}
		assertValidUnicodeString(attrs.commentId, "commentId", RICHTEXT_LIMITS.maxAttrLength);
		return attrs.commentId;
	}
	if (attrs !== undefined) {
		throw new TypeError(`markType ${markType} does not accept attrs`);
	}
	return null;
}

function decodeMarkAttrsVal(
	markType: RichTextMarkType,
	rawVal: unknown,
	requireParameterized: boolean
): RichTextMarkAttrs | undefined {
	if (rawVal === null) {
		if (requireParameterized && markType === "link") throw new TypeError("link mark requires non-empty href");
		if (requireParameterized && markType === "comment") throw new TypeError("comment mark requires non-empty commentId");
		return undefined;
	}
	if (typeof rawVal !== "string" || rawVal.length === 0) {
		throw new TypeError("invalid compact mark attrs value");
	}
	if (markType === "link") {
		assertValidUnicodeString(rawVal, "link href", RICHTEXT_LIMITS.maxAttrLength);
		return Object.freeze({ href: rawVal });
	}
	if (markType === "comment") {
		assertValidUnicodeString(rawVal, "commentId", RICHTEXT_LIMITS.maxAttrLength);
		return Object.freeze({ commentId: rawVal });
	}
	throw new TypeError(`markType ${markType} does not accept attrs`);
}

/** Return true if `value` looks like a compact tuple or compact action-envelope rich-text op (safe against hostile getters). */
export function isCompactRichTextOperation(
	value: unknown
): value is RichTextCompactTupleOperation | RichTextCompactActionOperation {
	if (Array.isArray(value)) return true;
	if (value === null || typeof value !== "object") return false;
	const proto = Object.getPrototypeOf(value) as object | null;
	if (proto !== null && proto !== Object.prototype) return false;
	const cDesc = Object.getOwnPropertyDescriptor(value, "c");
	return cDesc !== undefined && "value" in cDesc;
}

/**
 * Encode a verbose `RichTextEditOperation` into its compact tuple wire representation bound to `envelopeAuthor`.
 * Omits the redundant 64-hex author string (derived strictly from `row.author` / `executionContext.author` on decode),
 * shrinking single-keystroke canonical op deltas by 8x-17x (e.g. 387 B -> ~22-41 B).
 */
export function encodeCompactRichTextOp(
	op: RichTextEditOperation,
	envelopeAuthor: string,
	options?: Readonly<{ authorPrevalidated?: boolean }>
): RichTextCompactTupleOperation {
	if (options?.authorPrevalidated !== true) {
		assertValidAuthor(envelopeAuthor, false, false);
	}
	const lamport = captureInt(op.opId[0], 0);
	const seq = captureInt(op.opId[2], 0);
	const { epochRef, effectiveAuthor } = encodeEpochAndResolveEffectiveAuthor(op.opId[1], op.sourceEpoch, envelopeAuthor);

	switch (op.action) {
		case "insert": {
			if (op.itemId[0] !== effectiveAuthor || op.itemId[1] !== seq) {
				throw new TypeError("compact insert requires itemId to match authenticated opId author and seq");
			}
			assertValidUnicodeString(op.text, "insert text", RICHTEXT_LIMITS.maxInsertLength);
			if (seq > Number.MAX_SAFE_INTEGER - op.text.length) {
				throw new TypeError("compact insert sequence range exceeds MAX_SAFE_INTEGER");
			}
			const fallbackOffset = captureInt(op.fallbackOffset, 0, RICHTEXT_LIMITS.maxTotalRunChars);
			return Object.freeze([
				RICHTEXT_COMPACT_OP_CODES.insert,
				lamport,
				seq,
				encodeCompactItemRef(op.originLeft, effectiveAuthor),
				encodeCompactItemRef(op.originRight, effectiveAuthor),
				op.text,
				epochRef,
				fallbackOffset,
			] as const) as RichTextCompactInsertTuple;
		}
		case "delete": {
			const fallbackStart = captureInt(op.fallbackStart, 0, RICHTEXT_LIMITS.maxTotalRunChars);
			const fallbackEnd = captureInt(op.fallbackEnd, fallbackStart, RICHTEXT_LIMITS.maxTotalRunChars);
			return Object.freeze([
				RICHTEXT_COMPACT_OP_CODES.delete,
				lamport,
				seq,
				encodeCompactTargets(op.targets, effectiveAuthor),
				epochRef,
				fallbackStart,
				fallbackEnd - fallbackStart,
			] as const) as RichTextCompactDeleteTuple;
		}
		case "addMark": {
			const markCode = MARK_CODE_BY_TYPE[op.markType];
			if (markCode === undefined) throw new TypeError(`unsupported markType: ${String(op.markType)}`);
			const fallbackStart = captureInt(op.fallbackStart, 0, RICHTEXT_LIMITS.maxTotalRunChars);
			const fallbackEnd = captureInt(op.fallbackEnd, fallbackStart, RICHTEXT_LIMITS.maxTotalRunChars);
			const attrsVal = encodeMarkAttrsVal(op.markType, op.attrs, true);
			const defaultExpand = PERITEXT_DEFAULT_EXPAND[op.markType];
			const expandCode =
				op.expand === undefined || op.expand === defaultExpand
					? null
					: EXPAND_CODE_BY_POLICY[op.expand];
			if (expandCode === undefined) throw new TypeError("invalid Peritext expand policy");
			const covered =
				op.coveredTargets !== undefined && op.coveredTargets.length > 0
					? encodeCompactTargets(op.coveredTargets, effectiveAuthor)
					: null;
			const startRef = encodeCompactAnchorRef(op.start, effectiveAuthor);
			const endRef = encodeCompactAnchorRef(op.end, effectiveAuthor);
			if (covered !== null) {
				return Object.freeze([
					RICHTEXT_COMPACT_OP_CODES.addMark,
					lamport,
					seq,
					markCode,
					startRef,
					endRef,
					epochRef,
					fallbackStart,
					fallbackEnd - fallbackStart,
					attrsVal,
					expandCode,
					covered,
				] as const) as RichTextCompactAddMarkTuple;
			}
			if (expandCode !== null) {
				return Object.freeze([
					RICHTEXT_COMPACT_OP_CODES.addMark,
					lamport,
					seq,
					markCode,
					startRef,
					endRef,
					epochRef,
					fallbackStart,
					fallbackEnd - fallbackStart,
					attrsVal,
					expandCode,
				] as const) as RichTextCompactAddMarkTuple;
			}
			if (attrsVal !== null) {
				return Object.freeze([
					RICHTEXT_COMPACT_OP_CODES.addMark,
					lamport,
					seq,
					markCode,
					startRef,
					endRef,
					epochRef,
					fallbackStart,
					fallbackEnd - fallbackStart,
					attrsVal,
				] as const) as RichTextCompactAddMarkTuple;
			}
			return Object.freeze([
				RICHTEXT_COMPACT_OP_CODES.addMark,
				lamport,
				seq,
				markCode,
				startRef,
				endRef,
				epochRef,
				fallbackStart,
				fallbackEnd - fallbackStart,
			] as const) as RichTextCompactAddMarkTuple;
		}
		case "removeMark": {
			const markCode = MARK_CODE_BY_TYPE[op.markType];
			if (markCode === undefined) throw new TypeError(`unsupported markType: ${String(op.markType)}`);
			const fallbackStart = captureInt(op.fallbackStart, 0, RICHTEXT_LIMITS.maxTotalRunChars);
			const fallbackEnd = captureInt(op.fallbackEnd, fallbackStart, RICHTEXT_LIMITS.maxTotalRunChars);
			const attrsVal = encodeMarkAttrsVal(op.markType, op.attrs, false);
			const covered =
				op.coveredTargets !== undefined && op.coveredTargets.length > 0
					? encodeCompactTargets(op.coveredTargets, effectiveAuthor)
					: null;
			const obsDel =
				op.observedBoundaryDeletes !== undefined && op.observedBoundaryDeletes.length > 0
					? encodeCompactTargets(op.observedBoundaryDeletes, effectiveAuthor)
					: null;
			const startRef = encodeCompactAnchorRef(op.start, effectiveAuthor);
			const endRef = encodeCompactAnchorRef(op.end, effectiveAuthor);
			if (obsDel !== null) {
				return Object.freeze([
					RICHTEXT_COMPACT_OP_CODES.removeMark,
					lamport,
					seq,
					markCode,
					startRef,
					endRef,
					epochRef,
					fallbackStart,
					fallbackEnd - fallbackStart,
					attrsVal,
					covered,
					obsDel,
				] as const) as RichTextCompactRemoveMarkTuple;
			}
			if (covered !== null) {
				return Object.freeze([
					RICHTEXT_COMPACT_OP_CODES.removeMark,
					lamport,
					seq,
					markCode,
					startRef,
					endRef,
					epochRef,
					fallbackStart,
					fallbackEnd - fallbackStart,
					attrsVal,
					covered,
				] as const) as RichTextCompactRemoveMarkTuple;
			}
			if (attrsVal !== null) {
				return Object.freeze([
					RICHTEXT_COMPACT_OP_CODES.removeMark,
					lamport,
					seq,
					markCode,
					startRef,
					endRef,
					epochRef,
					fallbackStart,
					fallbackEnd - fallbackStart,
					attrsVal,
				] as const) as RichTextCompactRemoveMarkTuple;
			}
			return Object.freeze([
				RICHTEXT_COMPACT_OP_CODES.removeMark,
				lamport,
				seq,
				markCode,
				startRef,
				endRef,
				epochRef,
				fallbackStart,
				fallbackEnd - fallbackStart,
			] as const) as RichTextCompactRemoveMarkTuple;
		}
		case "replaceRange": {
			const fallbackStart = captureInt(op.fallbackStart, 0, RICHTEXT_LIMITS.maxTotalRunChars);
			const fallbackEnd = captureInt(op.fallbackEnd, fallbackStart, RICHTEXT_LIMITS.maxTotalRunChars);
			let insertTuple:
				| readonly [RichTextCompactItemRef, RichTextCompactItemRef, string]
				| null = null;
			if (op.insert !== undefined) {
				if (op.insert.itemId[0] !== effectiveAuthor || op.insert.itemId[1] !== seq) {
					throw new TypeError("compact replaceRange insert requires itemId to match authenticated opId author and seq");
				}
				assertValidUnicodeString(op.insert.text, "replaceRange insert text", RICHTEXT_LIMITS.maxInsertLength);
				if (seq > Number.MAX_SAFE_INTEGER - op.insert.text.length) {
					throw new TypeError("compact replaceRange sequence range exceeds MAX_SAFE_INTEGER");
				}
				insertTuple = Object.freeze([
					encodeCompactItemRef(op.insert.originLeft, effectiveAuthor),
					encodeCompactItemRef(op.insert.originRight, effectiveAuthor),
					op.insert.text,
				] as const);
			}
			return Object.freeze([
				RICHTEXT_COMPACT_OP_CODES.replaceRange,
				lamport,
				seq,
				encodeCompactTargets(op.deleteTargets, effectiveAuthor),
				insertTuple,
				epochRef,
				fallbackStart,
				fallbackEnd - fallbackStart,
			] as const) as RichTextCompactReplaceRangeTuple;
		}
	}
}

/**
 * Encode a `RichTextEditOperation` into a compact action-envelope object (`{ action, c }`)
 * compatible with `@ts-drp/protocol-v3` action-discriminated blueprint reducers (`~39–60 B`).
 */
export function encodeCompactRichTextActionOp(
	op: RichTextEditOperation,
	envelopeAuthor: string
): RichTextCompactActionOperation {
	const tuple = encodeCompactRichTextOp(op, envelopeAuthor);
	return Object.freeze({
		action: ACTION_BY_OP_CODE[tuple[0]]!,
		c: Object.freeze(tuple.slice(1)),
	});
}

/**
 * Strictly decode an untrusted compact tuple OR compact action-envelope operation into a deep-frozen,
 * validated `RichTextEditOperation`, binding `opId[1]` and `itemId[0]` strictly to `envelopeAuthor`.
 * Refuses hostile accessors, prototype pollution, non-canonical trailing nulls, and author spoofing.
 */
export function decodeCompactRichTextOp(
	value: unknown,
	envelopeAuthor: string,
	options?: Readonly<{ authorPrevalidated?: boolean }>
): RichTextEditOperation {
	if (typeof envelopeAuthor !== "string" || envelopeAuthor.length === 0) {
		throw new TypeError("compact rich-text operation requires authenticated envelope author");
	}
	if (options?.authorPrevalidated !== true) {
		assertValidAuthor(envelopeAuthor, false, false);
	}

	let opCode: number;
	let payload: readonly unknown[];
	let offset: number;

	if (Array.isArray(value)) {
		const arr = captureDenseArray(value);
		if (arr.length < 7) throw new TypeError("compact rich-text tuple too short");
		opCode = captureInt(arr[0], 0, 4);
		payload = arr;
		offset = 1;
	} else {
		if (value === null || typeof value !== "object") {
			throw new TypeError("invalid compact rich-text operation");
		}
		const proto = Object.getPrototypeOf(value) as object | null;
		if (proto !== null && proto !== Object.prototype) {
			throw new TypeError("invalid compact rich-text operation prototype");
		}
		const keys = Reflect.ownKeys(value);
		if (keys.length !== 2) throw new TypeError("compact rich-text action op must have exact keys action and c");
		const aDesc = Object.getOwnPropertyDescriptor(value, "action");
		const cDesc = Object.getOwnPropertyDescriptor(value, "c");
		if (
			aDesc === undefined ||
			aDesc.enumerable !== true ||
			!("value" in aDesc) ||
			typeof aDesc.value !== "string" ||
			cDesc === undefined ||
			cDesc.enumerable !== true ||
			!("value" in cDesc)
		) {
			throw new TypeError("invalid compact rich-text action op fields");
		}
		const mapped = OP_CODE_BY_ACTION[aDesc.value];
		if (mapped === undefined) throw new TypeError(`unknown compact rich-text action: ${aDesc.value}`);
		opCode = mapped;
		payload = captureDenseArray(cDesc.value);
		offset = 0;
	}

	const payloadLen = payload.length - offset;

	switch (opCode) {
		case 0: {
			if (payloadLen !== 7) throw new TypeError("compact insert tuple length mismatch");
			const lamport = captureInt(payload[offset], 0);
			const seq = captureInt(payload[offset + 1], 0);
			const { sourceEpoch, effectiveAuthor } = decodeEpochAndBindAuthor(payload[offset + 5], envelopeAuthor);
			const originLeft = decodeCompactItemRef(payload[offset + 2], effectiveAuthor, true);
			const originRight = decodeCompactItemRef(payload[offset + 3], effectiveAuthor, true);
			const text = assertValidUnicodeString(
				payload[offset + 4] as string,
				"insert text",
				RICHTEXT_LIMITS.maxInsertLength
			);
			if (seq > Number.MAX_SAFE_INTEGER - text.length) {
				throw new TypeError("compact insert sequence range exceeds MAX_SAFE_INTEGER");
			}
			const fallbackOffset = captureInt(payload[offset + 6], 0, RICHTEXT_LIMITS.maxTotalRunChars);
			return markProvedRichTextOp(
				Object.freeze({
					action: "insert" as const,
					opId: Object.freeze([lamport, effectiveAuthor, seq] as const),
					itemId: Object.freeze([effectiveAuthor, seq] as const),
					originLeft,
					originRight,
					text,
					sourceEpoch,
					fallbackOffset,
				}) as RichTextInsertOperation
			);
		}
		case 1: {
			if (payloadLen !== 6) throw new TypeError("compact delete tuple length mismatch");
			const lamport = captureInt(payload[offset], 0);
			const seq = captureInt(payload[offset + 1], 0);
			const { sourceEpoch, effectiveAuthor } = decodeEpochAndBindAuthor(payload[offset + 3], envelopeAuthor);
			const targets = decodeCompactTargets(payload[offset + 2], effectiveAuthor);
			const fallbackStart = captureInt(payload[offset + 4], 0, RICHTEXT_LIMITS.maxTotalRunChars);
			const fallbackLen = captureInt(payload[offset + 5], 0, RICHTEXT_LIMITS.maxTotalRunChars - fallbackStart);
			return markProvedRichTextOp(
				Object.freeze({
					action: "delete" as const,
					opId: Object.freeze([lamport, effectiveAuthor, seq] as const),
					targets,
					sourceEpoch,
					fallbackStart,
					fallbackEnd: fallbackStart + fallbackLen,
				}) as RichTextDeleteOperation
			);
		}
		case 2: {
			if (payloadLen < 8 || payloadLen > 11) throw new TypeError("compact addMark tuple length mismatch");
			const lamport = captureInt(payload[offset], 0);
			const seq = captureInt(payload[offset + 1], 0);
			const markCode = captureInt(payload[offset + 2], 0, RICHTEXT_MARK_TYPES.length - 1);
			const markType = RICHTEXT_MARK_TYPES[markCode]!;
			const { sourceEpoch, effectiveAuthor } = decodeEpochAndBindAuthor(payload[offset + 5], envelopeAuthor);
			const start = decodeCompactAnchorRef(payload[offset + 3], effectiveAuthor);
			const end = decodeCompactAnchorRef(payload[offset + 4], effectiveAuthor);
			const fallbackStart = captureInt(payload[offset + 6], 0, RICHTEXT_LIMITS.maxTotalRunChars);
			const fallbackLen = captureInt(payload[offset + 7], 0, RICHTEXT_LIMITS.maxTotalRunChars - fallbackStart);
			const rawAttrs = payloadLen >= 9 ? payload[offset + 8] : null;
			const rawExpand = payloadLen >= 10 ? payload[offset + 9] : null;
			const rawCovered = payloadLen >= 11 ? payload[offset + 10] : null;
			if (payloadLen === 9 && rawAttrs === null) throw new TypeError("non-canonical trailing null in compact addMark");
			if (payloadLen === 10 && rawExpand === null) throw new TypeError("non-canonical trailing null in compact addMark");
			if (payloadLen === 11 && rawCovered === null) throw new TypeError("non-canonical trailing null in compact addMark");
			const attrs = decodeMarkAttrsVal(markType, rawAttrs, true);
			let expand: PeritextExpandPolicy;
			if (rawExpand === null) {
				expand = PERITEXT_DEFAULT_EXPAND[markType];
			} else {
				const expCode = captureInt(rawExpand, 0, EXPAND_POLICIES.length - 1);
				expand = EXPAND_POLICIES[expCode]!;
				if (expand === PERITEXT_DEFAULT_EXPAND[markType]) {
					throw new TypeError("non-canonical default expandCode in compact addMark");
				}
			}
			let coveredTargets: readonly RichTextDeleteTarget[] | undefined;
			if (rawCovered !== null) {
				coveredTargets = decodeCompactTargets(rawCovered, effectiveAuthor);
				if (coveredTargets.length === 0) {
					throw new TypeError("non-canonical empty coveredTargets in compact addMark");
				}
			}
			return markProvedRichTextOp(
				Object.freeze({
					action: "addMark" as const,
					opId: Object.freeze([lamport, effectiveAuthor, seq] as const),
					markType,
					start,
					end,
					...(attrs !== undefined ? { attrs } : {}),
					expand,
					sourceEpoch,
					fallbackStart,
					fallbackEnd: fallbackStart + fallbackLen,
					...(coveredTargets !== undefined ? { coveredTargets } : {}),
				}) as RichTextAddMarkOperation
			);
		}
		case 3: {
			if (payloadLen < 8 || payloadLen > 11) throw new TypeError("compact removeMark tuple length mismatch");
			const lamport = captureInt(payload[offset], 0);
			const seq = captureInt(payload[offset + 1], 0);
			const markCode = captureInt(payload[offset + 2], 0, RICHTEXT_MARK_TYPES.length - 1);
			const markType = RICHTEXT_MARK_TYPES[markCode]!;
			const { sourceEpoch, effectiveAuthor } = decodeEpochAndBindAuthor(payload[offset + 5], envelopeAuthor);
			const start = decodeCompactAnchorRef(payload[offset + 3], effectiveAuthor);
			const end = decodeCompactAnchorRef(payload[offset + 4], effectiveAuthor);
			const fallbackStart = captureInt(payload[offset + 6], 0, RICHTEXT_LIMITS.maxTotalRunChars);
			const fallbackLen = captureInt(payload[offset + 7], 0, RICHTEXT_LIMITS.maxTotalRunChars - fallbackStart);
			const rawAttrs = payloadLen >= 9 ? payload[offset + 8] : null;
			const rawCovered = payloadLen >= 10 ? payload[offset + 9] : null;
			const rawObsDel = payloadLen >= 11 ? payload[offset + 10] : null;
			if (payloadLen === 9 && rawAttrs === null) throw new TypeError("non-canonical trailing null in compact removeMark");
			if (payloadLen === 10 && rawCovered === null) throw new TypeError("non-canonical trailing null in compact removeMark");
			if (payloadLen === 11 && rawObsDel === null) throw new TypeError("non-canonical trailing null in compact removeMark");
			const attrs = decodeMarkAttrsVal(markType, rawAttrs, false);
			let coveredTargets: readonly RichTextDeleteTarget[] | undefined;
			if (rawCovered !== null) {
				coveredTargets = decodeCompactTargets(rawCovered, effectiveAuthor);
				if (coveredTargets.length === 0) {
					throw new TypeError("non-canonical empty coveredTargets in compact removeMark");
				}
			}
			let observedBoundaryDeletes: readonly RichTextDeleteTarget[] | undefined;
			if (rawObsDel !== null) {
				observedBoundaryDeletes = decodeCompactTargets(rawObsDel, effectiveAuthor);
				if (observedBoundaryDeletes.length === 0) {
					throw new TypeError("non-canonical empty observedBoundaryDeletes in compact removeMark");
				}
			}
			return markProvedRichTextOp(
				Object.freeze({
					action: "removeMark" as const,
					opId: Object.freeze([lamport, effectiveAuthor, seq] as const),
					markType,
					start,
					end,
					...(attrs !== undefined ? { attrs } : {}),
					sourceEpoch,
					fallbackStart,
					fallbackEnd: fallbackStart + fallbackLen,
					...(coveredTargets !== undefined ? { coveredTargets } : {}),
					...(observedBoundaryDeletes !== undefined ? { observedBoundaryDeletes } : {}),
				}) as RichTextRemoveMarkOperation
			);
		}
		case 4: {
			if (payloadLen !== 7) throw new TypeError("compact replaceRange tuple length mismatch");
			const lamport = captureInt(payload[offset], 0);
			const seq = captureInt(payload[offset + 1], 0);
			const { sourceEpoch, effectiveAuthor } = decodeEpochAndBindAuthor(payload[offset + 4], envelopeAuthor);
			const deleteTargets = decodeCompactTargets(payload[offset + 2], effectiveAuthor);
			const rawInsert = payload[offset + 3];
			let insertSpec:
				| Readonly<{
						itemId: RichTextItemId;
						originLeft: RichTextItemId | null;
						originRight: RichTextItemId | null;
						text: string;
				  }>
				| undefined;
			if (rawInsert !== null) {
				const iTuple = captureDenseArray(rawInsert, 3);
				const insertText = assertValidUnicodeString(
					iTuple[2] as string,
					"replaceRange insert text",
					RICHTEXT_LIMITS.maxInsertLength
				);
				if (seq > Number.MAX_SAFE_INTEGER - insertText.length) {
					throw new TypeError("compact replaceRange sequence range exceeds MAX_SAFE_INTEGER");
				}
				insertSpec = Object.freeze({
					itemId: Object.freeze([effectiveAuthor, seq] as const),
					originLeft: decodeCompactItemRef(iTuple[0], effectiveAuthor, true),
					originRight: decodeCompactItemRef(iTuple[1], effectiveAuthor, true),
					text: insertText,
				});
			}
			const fallbackStart = captureInt(payload[offset + 5], 0, RICHTEXT_LIMITS.maxTotalRunChars);
			const fallbackLen = captureInt(payload[offset + 6], 0, RICHTEXT_LIMITS.maxTotalRunChars - fallbackStart);
			return markProvedRichTextOp(
				Object.freeze({
					action: "replaceRange" as const,
					opId: Object.freeze([lamport, effectiveAuthor, seq] as const),
					deleteTargets,
					...(insertSpec !== undefined ? { insert: insertSpec } : {}),
					sourceEpoch,
					fallbackStart,
					fallbackEnd: fallbackStart + fallbackLen,
				}) as RichTextReplaceRangeOperation
			);
		}
		default:
			throw new TypeError(`unknown compact rich-text opCode: ${String(opCode)}`);
	}
}

/** Direct O(1) cursor-accelerated builder producing a compact insert wire tuple (skips verbose object allocation). */
export function buildCompactInsertOp(
	state: RichTextState,
	author: string,
	seq: number,
	offset: number,
	text: string
): RichTextCompactInsertTuple {
	assertValidAuthor(author, false, false);
	const safeSeq = captureInt(seq, 0);
	assertValidUnicodeString(text, "insert text", RICHTEXT_LIMITS.maxInsertLength);
	if (safeSeq > Number.MAX_SAFE_INTEGER - text.length) {
		throw new TypeError("rich-text item sequence range exceeds MAX_SAFE_INTEGER");
	}
	const { clamped, originLeft, originRight } = getAlignedInsertContextAtOffset(state, offset);
	const lamport = nextSafeRichTextLamport(state);
	return Object.freeze([
		RICHTEXT_COMPACT_OP_CODES.insert,
		lamport,
		safeSeq,
		encodeCompactItemRef(originLeft, author),
		encodeCompactItemRef(originRight, author),
		text,
		state.epoch,
		clamped,
	] as const) as RichTextCompactInsertTuple;
}

export function buildCompactDeleteOp(
	state: RichTextState,
	author: string,
	seq: number,
	start: number,
	end: number
): RichTextCompactDeleteTuple {
	return encodeCompactRichTextOp(buildDeleteOp(state, author, seq, start, end), author) as RichTextCompactDeleteTuple;
}

export function buildCompactAddMarkOp(
	state: RichTextState,
	author: string,
	seq: number,
	start: number,
	end: number,
	markType: RichTextMarkType,
	attrs?: RichTextMarkAttrs,
	expand?: PeritextExpandPolicy
): RichTextCompactAddMarkTuple {
	return encodeCompactRichTextOp(
		buildAddMarkOp(state, author, seq, start, end, markType, attrs, expand),
		author
	) as RichTextCompactAddMarkTuple;
}

export function buildCompactRemoveMarkOp(
	state: RichTextState,
	author: string,
	seq: number,
	start: number,
	end: number,
	markType: RichTextMarkType,
	attrs?: RichTextMarkAttrs
): RichTextCompactRemoveMarkTuple {
	return encodeCompactRichTextOp(
		buildRemoveMarkOp(state, author, seq, start, end, markType, attrs),
		author
	) as RichTextCompactRemoveMarkTuple;
}

export function buildCompactReplaceRangeOp(
	state: RichTextState,
	author: string,
	seq: number,
	start: number,
	end: number,
	insertText: string
): RichTextCompactReplaceRangeTuple {
	return encodeCompactRichTextOp(
		buildReplaceRangeOp(state, author, seq, start, end, insertText),
		author
	) as RichTextCompactReplaceRangeTuple;
}

/** Encode a batch of `RichTextEditOperation` values into compact wire tuples bound to `envelopeAuthor`. */
export function encodeCompactRichTextOps(
	ops: readonly RichTextEditOperation[],
	envelopeAuthor: string
): readonly RichTextCompactTupleOperation[] {
	const out: RichTextCompactTupleOperation[] = new Array(ops.length);
	for (let i = 0; i < ops.length; i += 1) {
		out[i] = encodeCompactRichTextOp(ops[i]!, envelopeAuthor);
	}
	return Object.freeze(out);
}
