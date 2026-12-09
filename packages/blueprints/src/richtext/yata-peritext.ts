import {
	type CompactedBoundaryMark,
	type CompactedMarkSpan,
	PERITEXT_DEFAULT_EXPAND,
	type PeritextAnchor,
	type PeritextExpandPolicy,
	type PeritextMarkOp,
	RICHTEXT_LIMITS,
	RICHTEXT_MARK_TYPES,
	type RichTextAddMarkOperation,
	type RichTextBaseRemapSpan,
	type RichTextBaseSnapshot,
	type RichTextPrevRemap,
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
	type YataRun,
} from "./types.js";

const MARK_TYPE_SET: ReadonlySet<string> = new Set(RICHTEXT_MARK_TYPES);

/** Derived in-memory runtime index cached weakly beside a frozen `RichTextState`. Never authority. */
interface RichTextRuntimeIndex {
	readonly visibleLength: number;
	readonly tombstoneCount: number;
	readonly effectiveRuns: readonly YataRun[];
	/** Prefix visible offsets: `prefixVisible[i]` = visible chars strictly before `effectiveRuns[i]`. */
	readonly prefixVisible: Int32Array;
	/** Per-author sorted list of run indices for O(log k) item lookup. */
	readonly byAuthor: ReadonlyMap<string, readonly number[]>;
}

const stateIndexCache = new WeakMap<RichTextState, RichTextRuntimeIndex>();

/** Align a UTF-16 offset backward onto a valid Unicode codepoint boundary (never inside a surrogate pair). */
export function alignOffsetToCodePointBoundary(text: string, offset: number): number {
	let pos = Math.max(0, Math.min(offset, text.length));
	if (pos > 0 && pos < text.length) {
		const code = text.charCodeAt(pos);
		const prev = text.charCodeAt(pos - 1);
		if (code >= 0xdc00 && code <= 0xdfff && prev >= 0xd800 && prev <= 0xdbff) {
			pos -= 1;
		}
	}
	return pos;
}

/** Align a UTF-16 range end forward onto a valid Unicode codepoint boundary (never inside a surrogate pair). */
export function alignRangeEndToCodePointBoundary(text: string, start: number, rawEnd: number): number {
	let end = Math.max(start, Math.min(rawEnd, text.length));
	if (end > start && end < text.length) {
		const code = text.charCodeAt(end);
		const prev = text.charCodeAt(end - 1);
		if (code >= 0xdc00 && code <= 0xdfff && prev >= 0xd800 && prev <= 0xdbff) {
			end += 1;
		}
	}
	return end;
}

export function utf8ByteLength(value: string): number {
	let bytes = 0;
	for (let i = 0; i < value.length; i += 1) {
		const code = value.charCodeAt(i);
		if (code < 0x80) {
			bytes += 1;
		} else if (code < 0x800) {
			bytes += 2;
		} else if (code >= 0xd800 && code <= 0xdbff) {
			bytes += 4;
			i += 1;
		} else {
			bytes += 3;
		}
	}
	return bytes;
}

const DISPLACED_AUTHOR_SEP = "\u001f";
const DISPLACED_EPOCH_TAG_RE = /^e(?:0|[1-9][0-9]*)$/u;

export function assertValidAuthor(author: string, allowEmpty: boolean, allowNamespaced = true): string {
	if (typeof author !== "string") throw new TypeError("invalid rich-text author");
	if (!allowEmpty && author.length === 0) throw new TypeError("rich-text author cannot be empty");
	assertValidUnicodeString(author, "author", RICHTEXT_LIMITS.maxAuthorLength);
	const totalBytes = utf8ByteLength(author);
	if (totalBytes > RICHTEXT_LIMITS.maxAuthorLength) {
		throw new TypeError("rich-text author exceeds max UTF-8 byte length");
	}
	const sepIdx = author.indexOf(DISPLACED_AUTHOR_SEP);
	if (sepIdx < 0) {
		if (totalBytes > RICHTEXT_LIMITS.maxFreshAuthorBytes) {
			throw new TypeError("fresh rich-text author exceeds maxFreshAuthorBytes (96 UTF-8 bytes)");
		}
		return author;
	}
	if (!allowNamespaced) {
		throw new TypeError("fresh rich-text author cannot contain displaced namespace separator");
	}
	const baseAuthor = author.slice(0, sepIdx);
	const tag = author.slice(sepIdx + 1);
	if (
		baseAuthor.length === 0 ||
		utf8ByteLength(baseAuthor) > RICHTEXT_LIMITS.maxFreshAuthorBytes ||
		!DISPLACED_EPOCH_TAG_RE.test(tag) ||
		!Number.isSafeInteger(Number(tag.slice(1)))
	) {
		throw new TypeError("invalid displaced rich-text author namespace");
	}
	return author;
}

export function assertValidUnicodeString(value: string, label: string, maxLength: number): string {
	if (typeof value !== "string" || value.length > maxLength) {
		throw new TypeError(`invalid ${label}`);
	}
	for (let i = 0; i < value.length; i += 1) {
		const code = value.charCodeAt(i);
		// Disallow U+FEFF anywhere so splitting or deleting cannot expose a leading BOM that canonical decode strips.
		if (code === 0xfeff) {
			throw new TypeError(`${label} cannot contain U+FEFF`);
		}
		if (code >= 0xd800 && code <= 0xdbff) {
			if (i + 1 >= value.length) throw new TypeError(`${label} contains unpaired high surrogate`);
			const low = value.charCodeAt(i + 1);
			if (low < 0xdc00 || low > 0xdfff) throw new TypeError(`${label} contains unpaired high surrogate`);
			i += 1;
		} else if (code >= 0xdc00 && code <= 0xdfff) {
			throw new TypeError(`${label} contains unpaired low surrogate`);
		}
	}
	return value;
}

export function compareItemId(a: RichTextItemId, b: RichTextItemId): number {
	if (a[0] < b[0]) return -1;
	if (a[0] > b[0]) return 1;
	return a[1] - b[1];
}

export function itemIdsEqual(a: RichTextItemId | null, b: RichTextItemId | null): boolean {
	if (a === b) return true;
	if (a === null || b === null) return false;
	return a[0] === b[0] && a[1] === b[1];
}

export function compareOpId(a: RichTextOpId, b: RichTextOpId): number {
	if (a[0] !== b[0]) return a[0] - b[0];
	if (a[1] < b[1]) return -1;
	if (a[1] > b[1]) return 1;
	return a[2] - b[2];
}

export function markAttrsKey(attrs: RichTextMarkAttrs | undefined): string {
	if (attrs === undefined) return "";
	if (attrs.href !== undefined && attrs.commentId !== undefined) {
		return `h:${attrs.href}\u0000c:${attrs.commentId}`;
	}
	if (attrs.href !== undefined) return `h:${attrs.href}`;
	if (attrs.commentId !== undefined) return `c:${attrs.commentId}`;
	return "";
}

export function markAttrsEqual(a: RichTextMarkAttrs | undefined, b: RichTextMarkAttrs | undefined): boolean {
	if (a === b) return true;
	if (a === undefined || b === undefined) return false;
	return a.href === b.href && a.commentId === b.commentId;
}

function normalizeAttrs(
	markType: RichTextMarkType,
	attrs: RichTextMarkAttrs | undefined,
	requireParameterized = false
): RichTextMarkAttrs | undefined {
	if (attrs === undefined) {
		if (requireParameterized && markType === "link") {
			throw new TypeError("link mark requires non-empty href");
		}
		if (requireParameterized && markType === "comment") {
			throw new TypeError("comment mark requires non-empty commentId");
		}
		return undefined;
	}
	if (markType === "link") {
		if (typeof attrs.href !== "string" || attrs.href.length === 0) {
			throw new TypeError("link mark requires non-empty href");
		}
		assertValidUnicodeString(attrs.href, "link href", RICHTEXT_LIMITS.maxAttrLength);
		return Object.freeze({ href: attrs.href });
	}
	if (markType === "comment") {
		if (typeof attrs.commentId !== "string" || attrs.commentId.length === 0) {
			throw new TypeError("comment mark requires non-empty commentId");
		}
		assertValidUnicodeString(attrs.commentId, "commentId", RICHTEXT_LIMITS.maxAttrLength);
		return Object.freeze({ commentId: attrs.commentId });
	}
	return undefined;
}

function freezeItemId(id: RichTextItemId | null): RichTextItemId | null {
	if (id === null) return null;
	if (!Number.isSafeInteger(id[1]) || id[1] < 0) throw new TypeError("invalid item seq");
	assertValidAuthor(id[0], true);
	return Object.freeze([id[0], id[1] === 0 ? 0 : id[1]] as const);
}

function freezeOpId(opId: RichTextOpId): RichTextOpId {
	if (
		!Number.isSafeInteger(opId[0]) ||
		opId[0] < 0 ||
		!Number.isSafeInteger(opId[2]) ||
		opId[2] < 0
	) {
		throw new TypeError("invalid opId");
	}
	assertValidAuthor(opId[1], false);
	return Object.freeze([opId[0] === 0 ? 0 : opId[0], opId[1], opId[2] === 0 ? 0 : opId[2]] as const);
}

function freezeAnchor(anchor: PeritextAnchor): PeritextAnchor {
	if (anchor.side === "start" || anchor.side === "end") {
		if (anchor.itemId !== null) throw new TypeError("boundary anchor itemId must be null");
		return Object.freeze({ side: anchor.side, itemId: null });
	}
	if (anchor.side !== "before" && anchor.side !== "after") {
		throw new TypeError("invalid Peritext anchor side");
	}
	if (anchor.itemId === null) throw new TypeError("character anchor requires itemId");
	return Object.freeze({ side: anchor.side, itemId: freezeItemId(anchor.itemId) });
}

function makeBaseRun(text: string): YataRun {
	return Object.freeze({
		id: Object.freeze(["", 0] as const),
		len: text.length,
		text,
		originLeft: null,
		originRight: null,
		deleted: false,
	});
}

function materializeRuns(state: RichTextState): YataRun[] {
	if (state.runs.length > 0) return state.runs.slice();
	if (state.base.text.length === 0) return [];
	return [makeBaseRun(state.base.text)];
}

function getRuntimeIndex(state: RichTextState): RichTextRuntimeIndex {
	const cached = stateIndexCache.get(state);
	if (cached !== undefined) return cached;
	const effectiveRuns: readonly YataRun[] =
		state.runs.length > 0 ? state.runs : state.base.text.length > 0 ? Object.freeze([makeBaseRun(state.base.text)]) : Object.freeze([]);
	const prefixVisible = new Int32Array(effectiveRuns.length + 1);
	const byAuthor = new Map<string, number[]>();
	let visible = 0;
	let tombstones = 0;
	for (let i = 0; i < effectiveRuns.length; i += 1) {
		prefixVisible[i] = visible;
		const run = effectiveRuns[i]!;
		if (run.deleted) {
			tombstones += run.len;
		} else {
			visible += run.len;
		}
		const author = run.id[0];
		let list = byAuthor.get(author);
		if (list === undefined) {
			list = [];
			byAuthor.set(author, list);
		}
		list.push(i);
	}
	prefixVisible[effectiveRuns.length] = visible;
	// Sort each author's run index list by ascending `run.id[1]` for binary search.
	for (const list of byAuthor.values()) {
		if (list.length > 1) {
			list.sort((a, b) => effectiveRuns[a]!.id[1] - effectiveRuns[b]!.id[1]);
		}
	}
	const index: RichTextRuntimeIndex = {
		visibleLength: visible,
		tombstoneCount: tombstones,
		effectiveRuns,
		prefixVisible,
		byAuthor,
	};
	stateIndexCache.set(state, index);
	return index;
}

/** Find run index containing `[author, seq]` using linear scan (small) or author map. */
function findRunContainingInArray(runs: readonly YataRun[], id: RichTextItemId): number {
	const targetAuthor = id[0];
	const targetSeq = id[1];
	for (let i = 0; i < runs.length; i += 1) {
		const run = runs[i]!;
		if (run.id[0] === targetAuthor && targetSeq >= run.id[1] && targetSeq < run.id[1] + run.len) {
			return i;
		}
	}
	return -1;
}

/** Find run index containing `[author, seq]` using cached author binary search. */
function findRunContainingIndexed(index: RichTextRuntimeIndex, id: RichTextItemId): number {
	const list = index.byAuthor.get(id[0]);
	if (list === undefined || list.length === 0) return -1;
	const targetSeq = id[1];
	const runs = index.effectiveRuns;
	let lo = 0;
	let hi = list.length - 1;
	while (lo <= hi) {
		const mid = (lo + hi) >>> 1;
		const runIdx = list[mid]!;
		const run = runs[runIdx]!;
		if (targetSeq < run.id[1]) {
			hi = mid - 1;
		} else if (targetSeq >= run.id[1] + run.len) {
			lo = mid + 1;
		} else {
			return runIdx;
		}
	}
	return -1;
}

/** Split `runs[runIdx]` at relative offset `splitOffset` (`0 < splitOffset < run.len`) per exact YATA splitting law. */
function splitRunInPlace(runs: YataRun[], runIdx: number, splitOffset: number): void {
	const run = runs[runIdx]!;
	const leftLen = splitOffset;
	const rightLen = run.len - splitOffset;
	const leftRun: YataRun = Object.freeze({
		id: run.id,
		len: leftLen,
		text: run.text.slice(0, leftLen),
		originLeft: run.originLeft,
		originRight: run.originRight,
		deleted: run.deleted,
	});
	const rightRun: YataRun = Object.freeze({
		id: Object.freeze([run.id[0], run.id[1] + leftLen] as const),
		len: rightLen,
		text: run.text.slice(leftLen),
		originLeft: Object.freeze([run.id[0], run.id[1] + leftLen - 1] as const),
		originRight: run.originRight,
		deleted: run.deleted,
	});
	runs.splice(runIdx, 1, leftRun, rightRun);
}

/** Check whether two adjacent runs can be run-length coalesced without altering YATA semantics. */
function canCoalesceRuns(left: YataRun, right: YataRun): boolean {
	if (left.id[0] !== right.id[0]) return false;
	if (left.id[1] + left.len !== right.id[1]) return false;
	if (left.deleted !== right.deleted) return false;
	if (right.originLeft === null) return false;
	if (right.originLeft[0] !== left.id[0] || right.originLeft[1] !== left.id[1] + left.len - 1) return false;
	return itemIdsEqual(left.originRight, right.originRight);
}

function mergeTwoRuns(left: YataRun, right: YataRun): YataRun {
	return Object.freeze({
		id: left.id,
		len: left.len + right.len,
		text: left.text + right.text,
		originLeft: left.originLeft,
		originRight: left.originRight,
		deleted: left.deleted,
	});
}

/** Coalesce `runs[index]` with adjacent compatible runs and return the surviving merged run's index. */
function coalesceAround(runs: YataRun[], index: number): number {
	let idx = index;
	if (idx > 0 && idx < runs.length && canCoalesceRuns(runs[idx - 1]!, runs[idx]!)) {
		runs.splice(idx - 1, 2, mergeTwoRuns(runs[idx - 1]!, runs[idx]!));
		idx -= 1;
	}
	if (idx >= 0 && idx + 1 < runs.length && canCoalesceRuns(runs[idx]!, runs[idx + 1]!)) {
		runs.splice(idx, 2, mergeTwoRuns(runs[idx]!, runs[idx + 1]!));
	}
	return idx;
}

/** Create an empty or pre-seeded compacted `v3-richtext.v1` state. */
export function createRichTextState(initialText = "", epoch = 0): RichTextState {
	if (!Number.isSafeInteger(epoch) || epoch < 0) throw new TypeError("invalid epoch");
	assertValidUnicodeString(initialText, "initialText", RICHTEXT_LIMITS.maxTextLength);
	const base: RichTextBaseSnapshot = Object.freeze({
		epoch: epoch === 0 ? 0 : epoch,
		text: initialText,
		marks: Object.freeze([]),
	});
	return Object.freeze({
		version: 1 as const,
		epoch: epoch === 0 ? 0 : epoch,
		base,
		runs: Object.freeze([]),
		markOps: Object.freeze([]),
		maxLamport: 0,
	});
}

/** Return the visible plain text of a `RichTextState`. */
export function getRichTextVisibleText(state: RichTextState): string {
	if (state.runs.length === 0) return state.base.text;
	let out = "";
	for (let i = 0; i < state.runs.length; i += 1) {
		const run = state.runs[i]!;
		if (!run.deleted) out += run.text;
	}
	return out;
}

/** Return visible character length in O(1) via weak index cache. */
export function getRichTextVisibleLength(state: RichTextState): number {
	if (state.runs.length === 0) return state.base.text.length;
	return getRuntimeIndex(state).visibleLength;
}

/** Return current active-epoch tombstone character count (strictly 0 after `compactRichTextEpoch`). */
export function getRichTextTombstoneCount(state: RichTextState): number {
	if (state.runs.length === 0) return 0;
	return getRuntimeIndex(state).tombstoneCount;
}

/** Find the visible character index of a given character `itemId` (`before` = strictly before; `after` = including). */
export function resolveAnchorToVisibleOffset(state: RichTextState, anchor: PeritextAnchor): number {
	const index = getRuntimeIndex(state);
	if (anchor.side === "start") return 0;
	if (anchor.side === "end") return index.visibleLength;
	if (anchor.itemId === null) return 0;
	const runIdx = findRunContainingIndexed(index, anchor.itemId);
	if (runIdx < 0) {
		return anchor.side === "before" ? 0 : index.visibleLength;
	}
	const run = index.effectiveRuns[runIdx]!;
	const beforeRun = index.prefixVisible[runIdx]!;
	if (run.deleted) {
		return beforeRun;
	}
	const offsetInRun = anchor.itemId[1] - run.id[1];
	return anchor.side === "before" ? beforeRun + offsetInRun : beforeRun + offsetInRun + 1;
}

/** O(log R) UTF-16 code unit lookup at visible offset `visOffset` (zero full-string allocation!). */
function getCharCodeAtVisibleOffset(state: RichTextState, visOffset: number): number {
	if (state.runs.length === 0) {
		return state.base.text.charCodeAt(visOffset);
	}
	const index = getRuntimeIndex(state);
	const runs = index.effectiveRuns;
	const prefix = index.prefixVisible;
	let lo = 0;
	let hi = runs.length - 1;
	while (lo < hi) {
		const mid = (lo + hi + 1) >>> 1;
		if (prefix[mid]! <= visOffset) {
			lo = mid;
		} else {
			hi = mid - 1;
		}
	}
	while (lo < runs.length && (runs[lo]!.deleted || prefix[lo]! + runs[lo]!.len <= visOffset)) {
		lo += 1;
	}
	const run = runs[lo]!;
	return run.text.charCodeAt(visOffset - prefix[lo]!);
}

/** O(log R) alignment of a visible UTF-16 offset backward onto a valid Unicode codepoint boundary. */
function alignVisibleOffset(state: RichTextState, offset: number): number {
	const visLen = getRichTextVisibleLength(state);
	let pos = Math.max(0, Math.min(offset, visLen));
	if (pos > 0 && pos < visLen) {
		const code = getCharCodeAtVisibleOffset(state, pos);
		const prev = getCharCodeAtVisibleOffset(state, pos - 1);
		if (code >= 0xdc00 && code <= 0xdfff && prev >= 0xd800 && prev <= 0xdbff) {
			pos -= 1;
		}
	}
	return pos;
}

/** O(log R) alignment of a visible UTF-16 range end forward onto a valid Unicode codepoint boundary. */
function alignVisibleRangeEnd(state: RichTextState, start: number, rawEnd: number): number {
	const visLen = getRichTextVisibleLength(state);
	let end = Math.max(start, Math.min(rawEnd, visLen));
	if (end > start && end < visLen) {
		const code = getCharCodeAtVisibleOffset(state, end);
		const prev = getCharCodeAtVisibleOffset(state, end - 1);
		if (code >= 0xdc00 && code <= 0xdfff && prev >= 0xd800 && prev <= 0xdbff) {
			end += 1;
		}
	}
	return end;
}

function markAttrsCharLength(attrs: RichTextMarkAttrs | undefined): number {
	if (attrs === undefined) return 0;
	return (attrs.href?.length ?? 0) + (attrs.commentId?.length ?? 0);
}

/** Derive a safe starting per-author sequence strictly above all active-epoch runs and markOps by `author`. */
export function deriveNextAuthorSeq(state: RichTextState, author: string): number {
	let next = 0;
	for (let i = 0; i < state.runs.length; i += 1) {
		const run = state.runs[i]!;
		if (run.id[0] === author) {
			const end = run.id[1] + run.len;
			if (end > next) next = end;
		}
	}
	for (let i = 0; i < state.markOps.length; i += 1) {
		const op = state.markOps[i]!;
		if (op.opId[1] === author) {
			const end = op.opId[2] + 1;
			if (end > next) next = end;
		}
	}
	return next;
}

/**
 * Symmetric, monotonic, delivery-order-independent upper bound covering BOTH stored attribute chars
 * (including conditional `removeMark` attrs) AND worst-case compacted fragmentation from overlapping
 * additions and removals (`storedAttrSum + paramOpCount * maxAttr`).
 * Every prefix in every causal delivery order has bound <= final bound, guaranteeing 100% delivery-order-independent
 * admission AND guaranteeing `captureRichTextState` and `compactRichTextEpoch` never overflow!
 */
export function getMonotoneMarkAttrBound(state: RichTextState): number {
	let storedAttrSum = 0;
	let maxAttr = 0;
	let paramOpCount = 0;
	for (let i = 0; i < state.base.marks.length; i += 1) {
		const len = markAttrsCharLength(state.base.marks[i]!.attrs);
		if (len > 0) {
			storedAttrSum += len;
			if (len > maxAttr) maxAttr = len;
		}
	}
	if (state.base.boundaryMarks !== undefined) {
		for (let i = 0; i < state.base.boundaryMarks.length; i += 1) {
			const bm = state.base.boundaryMarks[i]!;
			const len = markAttrsCharLength(bm.attrs);
			if (len > 0) {
				storedAttrSum += len;
				if (len > maxAttr) maxAttr = len;
			}
			// Retained parameterized boundary marks can fragment spanning parameterized marks on subsequent inserts!
			if (bm.markType === "link" || bm.markType === "comment") {
				paramOpCount += 1;
			}
		}
	}
	for (let i = 0; i < state.markOps.length; i += 1) {
		const op = state.markOps[i]!;
		const len = markAttrsCharLength(op.attrs);
		if (len > 0) {
			storedAttrSum += len;
			if (op.kind === "addMark" && len > maxAttr) maxAttr = len;
		}
		if (op.markType === "link" || op.markType === "comment") {
			paramOpCount += 1;
		}
	}
	return storedAttrSum + paramOpCount * 3 * maxAttr;
}

/** Total UTF-16 character length of all mark attributes across `base.marks` and `markOps`. */
export function getTotalMarkAttrChars(state: RichTextState): number {
	let total = 0;
	for (let i = 0; i < state.base.marks.length; i += 1) {
		total += markAttrsCharLength(state.base.marks[i]!.attrs);
	}
	for (let i = 0; i < state.markOps.length; i += 1) {
		total += markAttrsCharLength(state.markOps[i]!.attrs);
	}
	return total;
}

/** Locate the YATA character ID at visible character index `visOffset` (`0 <= visOffset < visibleLength`). */
export function getItemIdAtVisibleOffset(state: RichTextState, visOffset: number): RichTextItemId | null {
	const index = getRuntimeIndex(state);
	if (visOffset < 0 || visOffset >= index.visibleLength) return null;
	// Binary search `prefixVisible` for the last run with `prefixVisible[i] <= visOffset` that is not deleted.
	const runs = index.effectiveRuns;
	const prefix = index.prefixVisible;
	let lo = 0;
	let hi = runs.length - 1;
	while (lo < hi) {
		const mid = (lo + hi + 1) >>> 1;
		if (prefix[mid]! <= visOffset) {
			lo = mid;
		} else {
			hi = mid - 1;
		}
	}
	// If runs[lo] is deleted, advance right until we find the non-deleted run covering visOffset.
	while (lo < runs.length && (runs[lo]!.deleted || prefix[lo]! + runs[lo]!.len <= visOffset)) {
		lo += 1;
	}
	if (lo >= runs.length) return null;
	const run = runs[lo]!;
	const delta = visOffset - prefix[lo]!;
	return Object.freeze([run.id[0], run.id[1] + delta] as const);
}

/**
 * Compute exact YATA `(originLeft, originRight)` for inserting at visible offset `offset` (`0 <= offset <= visibleLength`).
 * Upkeeps the YATA Empty-Origin-Interval Axiom: `(originLeft, originRight)` are ALWAYS immediate neighbors in
 * `effectiveRuns` (never skipping tombstones) so concurrent inserts converge across every causal delivery order!
 */
export function getInsertOriginsAtOffset(
	state: RichTextState,
	offset: number
): Readonly<{ originLeft: RichTextItemId | null; originRight: RichTextItemId | null }> {
	const index = getRuntimeIndex(state);
	const runs = index.effectiveRuns;
	const clamped = Math.max(0, Math.min(offset, index.visibleLength));
	if (runs.length === 0) {
		return Object.freeze({ originLeft: null, originRight: null });
	}
	if (clamped === 0) {
		const firstRun = runs[0]!;
		return Object.freeze({
			originLeft: null,
			originRight: Object.freeze([firstRun.id[0], firstRun.id[1]] as const),
		});
	}
	// Locate the exact `(runIdx, delta)` of the visible character at `clamped - 1`.
	const visTarget = clamped - 1;
	const prefix = index.prefixVisible;
	let lo = 0;
	let hi = runs.length - 1;
	while (lo < hi) {
		const mid = (lo + hi + 1) >>> 1;
		if (prefix[mid]! <= visTarget) {
			lo = mid;
		} else {
			hi = mid - 1;
		}
	}
	while (lo < runs.length && (runs[lo]!.deleted || prefix[lo]! + runs[lo]!.len <= visTarget)) {
		lo += 1;
	}
	const leftRun = runs[lo]!;
	const delta = visTarget - prefix[lo]!;
	const originLeft = Object.freeze([leftRun.id[0], leftRun.id[1] + delta] as const);
	let originRight: RichTextItemId | null;
	if (delta + 1 < leftRun.len) {
		originRight = Object.freeze([leftRun.id[0], leftRun.id[1] + delta + 1] as const);
	} else if (lo + 1 < runs.length) {
		const nextRun = runs[lo + 1]!;
		originRight = Object.freeze([nextRun.id[0], nextRun.id[1]] as const);
	} else {
		originRight = null;
	}
	return Object.freeze({ originLeft, originRight });
}

/** Collect exact YATA `RichTextDeleteTarget` ranges covering visible slice `[start, end)`. */
export function getDeleteTargetsForRange(
	state: RichTextState,
	start: number,
	end: number
): readonly RichTextDeleteTarget[] {
	const index = getRuntimeIndex(state);
	const from = Math.max(0, Math.min(start, index.visibleLength));
	const to = Math.max(from, Math.min(end, index.visibleLength));
	if (from >= to) return Object.freeze([]);
	const targets: RichTextDeleteTarget[] = [];
	const runs = index.effectiveRuns;
	const prefix = index.prefixVisible;
	// Binary search first run where visible end > from.
	let lo = 0;
	let hi = runs.length;
	while (lo < hi) {
		const mid = (lo + hi) >>> 1;
		const run = runs[mid]!;
		const runEnd = prefix[mid]! + (run.deleted ? 0 : run.len);
		if (runEnd <= from) {
			lo = mid + 1;
		} else {
			hi = mid;
		}
	}
	for (let i = lo; i < runs.length; i += 1) {
		const run = runs[i]!;
		const runStart = prefix[i]!;
		if (runStart >= to) break;
		if (run.deleted) continue;
		const runEnd = runStart + run.len;
		const sliceStart = Math.max(from, runStart) - runStart;
		const sliceEnd = Math.min(to, runEnd) - runStart;
		if (sliceEnd > sliceStart) {
			targets.push(Object.freeze([run.id[0], run.id[1] + sliceStart, sliceEnd - sliceStart] as const));
		}
	}
	return Object.freeze(targets);
}

/** Build Peritext `(start, end)` anchors for visible range `[start, end)` under the given expand policy. */
export function getPeritextAnchorsForRange(
	state: RichTextState,
	start: number,
	end: number,
	expand: PeritextExpandPolicy
): Readonly<{ start: PeritextAnchor; end: PeritextAnchor }> {
	const visLen = getRichTextVisibleLength(state);
	const from = Math.max(0, Math.min(start, visLen));
	const to = Math.max(from, Math.min(end, visLen));
	if (from >= to) {
		const anchor =
			from === 0
				? Object.freeze({ side: "start" as const, itemId: null })
				: Object.freeze({ side: "after" as const, itemId: getItemIdAtVisibleOffset(state, from - 1) });
		return Object.freeze({ start: anchor, end: anchor });
	}
	let startAnchor: PeritextAnchor;
	if (expand === "before" || expand === "both") {
		startAnchor =
			from === 0
				? Object.freeze({ side: "start" as const, itemId: null })
				: Object.freeze({ side: "after" as const, itemId: getItemIdAtVisibleOffset(state, from - 1) });
	} else {
		startAnchor = Object.freeze({ side: "before" as const, itemId: getItemIdAtVisibleOffset(state, from) });
	}

	let endAnchor: PeritextAnchor;
	if (expand === "after" || expand === "both") {
		endAnchor =
			to >= visLen
				? Object.freeze({ side: "end" as const, itemId: null })
				: Object.freeze({ side: "before" as const, itemId: getItemIdAtVisibleOffset(state, to) });
	} else {
		endAnchor = Object.freeze({ side: "after" as const, itemId: getItemIdAtVisibleOffset(state, to - 1) });
	}
	return Object.freeze({ start: startAnchor, end: endAnchor });
}

/**
 * Integrate a single YATA insert run into `runs` (mutates `runs` in-place on the caller's working copy).
 * Implements exact YATA/Yjs conflict resolution with run-length splitting and coalescing.
 */
function integrateInsertIntoRuns(
	runs: YataRun[],
	itemId: RichTextItemId,
	originLeft: RichTextItemId | null,
	originRight: RichTextItemId | null,
	text: string
): boolean {
	if (text.length === 0) return false;
	const newLen = text.length;

	// Fast path: check sequential typing coalesce at the end of an existing run (very common hot path!).
	if (originLeft !== null && originRight === null && runs.length > 0) {
		const lastIdx = runs.length - 1;
		const last = runs[lastIdx]!;
		if (
			!last.deleted &&
			last.id[0] === itemId[0] &&
			last.id[1] + last.len === itemId[1] &&
			originLeft[0] === last.id[0] &&
			originLeft[1] === last.id[1] + last.len - 1 &&
			last.originRight === null &&
			findRunContainingInArray(runs, itemId) < 0
		) {
			runs[lastIdx] = Object.freeze({
				id: last.id,
				len: last.len + newLen,
				text: last.text + text,
				originLeft: last.originLeft,
				originRight: last.originRight,
				deleted: false,
			});
			return true;
		}
	}

	// Idempotency check: skip if this exact item range is already present.
	const existing = findRunContainingInArray(runs, itemId);
	if (existing >= 0) {
		return false;
	}

	// Locate and split at `originLeft` (so `runs[leftIdx]` ends exactly at `originLeft`).
	let leftIdx = -1;
	let didSplitLeft = false;
	if (originLeft !== null) {
		leftIdx = findRunContainingInArray(runs, originLeft);
		if (leftIdx >= 0) {
			const leftRun = runs[leftIdx]!;
			const offsetInLeft = originLeft[1] - leftRun.id[1];
			if (offsetInLeft < leftRun.len - 1) {
				splitRunInPlace(runs, leftIdx, offsetInLeft + 1);
				didSplitLeft = true;
			}
		}
	}

	// Locate and split at `originRight` (so `runs[rightIdx]` starts exactly at `originRight`).
	let rightIdx = runs.length;
	let didSplitRight = false;
	if (originRight !== null) {
		const foundRight = findRunContainingInArray(runs, originRight);
		if (foundRight >= 0) {
			const rightRun = runs[foundRight]!;
			const offsetInRight = originRight[1] - rightRun.id[1];
			if (offsetInRight > 0) {
				splitRunInPlace(runs, foundRight, offsetInRight);
				rightIdx = foundRight + 1;
				didSplitRight = true;
			} else {
				rightIdx = foundRight;
			}
		}
	}

	// Guard against inverted causal references (defensive clamp to keep deterministic termination).
	if (rightIdx <= leftIdx) {
		rightIdx = leftIdx + 1;
	}

	// Exact YATA/Yjs conflict scan over `(leftIdx, rightIdx)`:
	//   itemsBeforeOrigin = runs[leftIdx + 1 .. i - 1]
	//   conflictingItems  = runs[dest .. i - 1]
	//   o.originLeft in itemsBeforeOrigin \ conflictingItems  <=>  leftIdx < oLeftIdx && oLeftIdx < dest
	// For large conflict windows (> 16 runs), build an O(R log R) per-author index once so lookups are O(log K) instead of O(R)!
	let scanByAuthor: Map<string, number[]> | undefined;
	if (rightIdx - leftIdx > 16) {
		scanByAuthor = new Map<string, number[]>();
		for (let k = 0; k < runs.length; k += 1) {
			const author = runs[k]!.id[0];
			let list = scanByAuthor.get(author);
			if (list === undefined) {
				list = [];
				scanByAuthor.set(author, list);
			}
			list.push(k);
		}
		for (const list of scanByAuthor.values()) {
			if (list.length > 1) {
				list.sort((a, b) => runs[a]!.id[1] - runs[b]!.id[1]);
			}
		}
	}
	const lookupRunIdx = (id: RichTextItemId): number => {
		if (scanByAuthor === undefined) {
			return findRunContainingInArray(runs, id);
		}
		const list = scanByAuthor.get(id[0]);
		if (list === undefined) return -1;
		const seq = id[1];
		let lo = 0;
		let hi = list.length - 1;
		while (lo <= hi) {
			const mid = (lo + hi) >>> 1;
			const runIdx = list[mid]!;
			const run = runs[runIdx]!;
			if (seq < run.id[1]) {
				hi = mid - 1;
			} else if (seq >= run.id[1] + run.len) {
				lo = mid + 1;
			} else {
				return runIdx;
			}
		}
		return -1;
	};

	let dest = leftIdx + 1;
	for (let i = leftIdx + 1; i < rightIdx; i += 1) {
		const o = runs[i]!;
		if (itemIdsEqual(o.originLeft, originLeft)) {
			// Case 1: identical originLeft -> tie-break deterministically by itemId.
			if (compareItemId(o.id, itemId) < 0) {
				dest = i + 1;
			} else if (itemIdsEqual(o.originRight, originRight)) {
				break;
			}
		} else if (o.originLeft !== null) {
			const oLeftIdx = lookupRunIdx(o.originLeft);
			if (oLeftIdx > leftIdx) {
				if (oLeftIdx < dest) {
					dest = i + 1;
				}
			} else {
				// o.originLeft is at or left of leftIdx (and not equal to originLeft): non-crossing stop.
				break;
			}
		} else {
			// o.originLeft === null while item.originLeft !== null => strictly left of originLeft: stop.
			break;
		}
	}

	const newRun: YataRun = Object.freeze({
		id: itemId,
		len: newLen,
		text,
		originLeft,
		originRight,
		deleted: false,
	});
	runs.splice(dest, 0, newRun);
	let rightAfterDest = rightIdx + 1;
	const beforeLen = runs.length;
	coalesceAround(runs, dest);
	rightAfterDest -= beforeLen - runs.length;
	// Re-canonicalize any temporary split at leftIdx or rightIdx if the new item did not land inside that split!
	if (didSplitLeft && leftIdx >= 0 && leftIdx + 1 < runs.length) {
		const lenBeforeLeft = runs.length;
		coalesceAround(runs, leftIdx);
		rightAfterDest -= lenBeforeLeft - runs.length;
	}
	if (didSplitRight && rightAfterDest > 0 && rightAfterDest < runs.length) {
		coalesceAround(runs, rightAfterDest);
	}
	return true;
}

/** Tombstone every character covered by `targets` in `runs` in O(R + T log T) time (mutates `runs` in-place on working copy). */
function integrateDeleteIntoRuns(runs: YataRun[], targets: readonly RichTextDeleteTarget[]): boolean {
	if (targets.length === 0 || runs.length === 0) return false;
	if (targets.length <= 4) {
		let changed = false;
		for (let t = 0; t < targets.length; t += 1) {
			const [author, startSeq, len] = targets[t]!;
			if (len <= 0) continue;
			const endSeq = startSeq + len;
			let i = 0;
			while (i < runs.length) {
				const run = runs[i]!;
				if (run.id[0] !== author) {
					i += 1;
					continue;
				}
				const runStart = run.id[1];
				const runEnd = runStart + run.len;
				if (runEnd <= startSeq || runStart >= endSeq || run.deleted) {
					i += 1;
					continue;
				}
				if (startSeq > runStart) {
					splitRunInPlace(runs, i, startSeq - runStart);
					i += 1;
					continue;
				}
				const current = runs[i]!;
				if (endSeq < current.id[1] + current.len) {
					splitRunInPlace(runs, i, endSeq - current.id[1]);
				}
				const targetRun = runs[i]!;
				runs[i] = Object.freeze({
					id: targetRun.id,
					len: targetRun.len,
					text: targetRun.text,
					originLeft: targetRun.originLeft,
					originRight: targetRun.originRight,
					deleted: true,
				});
				const survivingIdx = coalesceAround(runs, i);
				changed = true;
				i = survivingIdx + 1;
			}
		}
		return changed;
	}

	// Bulk O(R + T log T) path: group targets by author, merge overlapping/adjacent intervals, then perform one linear pass over `runs`.
	const rawByAuthor = new Map<string, Array<[number, number]>>();
	for (let t = 0; t < targets.length; t += 1) {
		const [author, startSeq, len] = targets[t]!;
		if (len <= 0) continue;
		let list = rawByAuthor.get(author);
		if (list === undefined) {
			list = [];
			rawByAuthor.set(author, list);
		}
		list.push([startSeq, startSeq + len]);
	}
	if (rawByAuthor.size === 0) return false;

	const mergedByAuthor = new Map<string, readonly (readonly [number, number])[]>();
	for (const [author, list] of rawByAuthor.entries()) {
		list.sort((a, b) => a[0] - b[0]);
		const merged: Array<readonly [number, number]> = [];
		let curStart = list[0]![0];
		let curEnd = list[0]![1];
		for (let k = 1; k < list.length; k += 1) {
			const [s, e] = list[k]!;
			if (s <= curEnd) {
				if (e > curEnd) curEnd = e;
			} else {
				merged.push([curStart, curEnd]);
				curStart = s;
				curEnd = e;
			}
		}
		merged.push([curStart, curEnd]);
		mergedByAuthor.set(author, merged);
	}

	const pushCoalesced = (out: YataRun[], run: YataRun): void => {
		if (out.length > 0 && canCoalesceRuns(out[out.length - 1]!, run)) {
			const prev = out[out.length - 1]!;
			out[out.length - 1] = Object.freeze({
				id: prev.id,
				len: prev.len + run.len,
				text: prev.text + run.text,
				originLeft: prev.originLeft,
				originRight: prev.originRight,
				deleted: prev.deleted,
			});
			return;
		}
		out.push(run);
	};

	const nextRuns: YataRun[] = [];
	let changed = false;
	for (let i = 0; i < runs.length; i += 1) {
		const run = runs[i]!;
		if (run.deleted) {
			pushCoalesced(nextRuns, run);
			continue;
		}
		const intervals = mergedByAuthor.get(run.id[0]);
		if (intervals === undefined) {
			pushCoalesced(nextRuns, run);
			continue;
		}
		const runStart = run.id[1];
		const runEnd = runStart + run.len;
		// Binary search for the first interval with `interval[1] > runStart`.
		let lo = 0;
		let hi = intervals.length;
		while (lo < hi) {
			const mid = (lo + hi) >>> 1;
			if (intervals[mid]![1] <= runStart) lo = mid + 1;
			else hi = mid;
		}
		if (lo >= intervals.length || intervals[lo]![0] >= runEnd) {
			pushCoalesced(nextRuns, run);
			continue;
		}
		let pos = runStart;
		let curOriginLeft = run.originLeft;
		while (lo < intervals.length && intervals[lo]![0] < runEnd && pos < runEnd) {
			const [ivStart, ivEnd] = intervals[lo]!;
			if (ivStart > pos) {
				const liveLen = Math.min(ivStart, runEnd) - pos;
				const sliceOffset = pos - runStart;
				pushCoalesced(
					nextRuns,
					Object.freeze({
						id: Object.freeze([run.id[0], pos] as const),
						len: liveLen,
						text: run.text.slice(sliceOffset, sliceOffset + liveLen),
						originLeft: curOriginLeft,
						originRight: run.originRight,
						deleted: false,
					})
				);
				pos += liveLen;
				curOriginLeft = Object.freeze([run.id[0], pos - 1] as const);
			}
			const delEnd = Math.min(ivEnd, runEnd);
			if (delEnd > pos) {
				const delLen = delEnd - pos;
				const sliceOffset = pos - runStart;
				pushCoalesced(
					nextRuns,
					Object.freeze({
						id: Object.freeze([run.id[0], pos] as const),
						len: delLen,
						text: run.text.slice(sliceOffset, sliceOffset + delLen),
						originLeft: curOriginLeft,
						originRight: run.originRight,
						deleted: true,
					})
				);
				pos = delEnd;
				curOriginLeft = Object.freeze([run.id[0], pos - 1] as const);
				changed = true;
			}
			lo += 1;
		}
		if (pos < runEnd) {
			const remLen = runEnd - pos;
			const sliceOffset = pos - runStart;
			pushCoalesced(
				nextRuns,
				Object.freeze({
					id: Object.freeze([run.id[0], pos] as const),
					len: remLen,
					text: run.text.slice(sliceOffset, sliceOffset + remLen),
					originLeft: curOriginLeft,
					originRight: run.originRight,
					deleted: false,
				})
			);
		}
	}
	if (changed) {
		runs.length = 0;
		for (let i = 0; i < nextRuns.length; i += 1) runs.push(nextRuns[i]!);
	}
	return changed;
}

/** Insert a Peritext mark op into `markOps` in strict ascending `opId` order (idempotent). */
function insertMarkOpSorted(markOps: readonly PeritextMarkOp[], op: PeritextMarkOp): readonly PeritextMarkOp[] {
	// Binary search for exact insertion position.
	let lo = 0;
	let hi = markOps.length;
	while (lo < hi) {
		const mid = (lo + hi) >>> 1;
		const cmp = compareOpId(markOps[mid]!.opId, op.opId);
		if (cmp === 0) {
			// Idempotent duplicate opId.
			return markOps;
		}
		if (cmp < 0) {
			lo = mid + 1;
		} else {
			hi = mid;
		}
	}
	const next = markOps.slice();
	next.splice(lo, 0, op);
	return Object.freeze(next);
}

/** Check whether a YATA item ID is currently tombstoned (or absent -> treated as non-deleted). */
function isItemDeletedInIndex(index: RichTextRuntimeIndex, id: RichTextItemId | null): boolean {
	if (id === null) return false;
	const runIdx = findRunContainingIndexed(index, id);
	return runIdx >= 0 && index.effectiveRuns[runIdx]!.deleted;
}

/**
 * Derive exact effective Peritext boundary expansion policy for `(start, end)` anchors given live/tombstone positions:
 * - An insertion at visible offset `s` lands strictly AFTER `start` iff `start` is `"start"` or `after(liveItem)`.
 * - An insertion at visible offset `e` lands strictly BEFORE `end` iff `end` is `"end"`, `before(item)`, or `after(tombstone)`.
 */
function inferEffectiveExpandPolicy(
	index: RichTextRuntimeIndex,
	start: PeritextAnchor,
	end: PeritextAnchor
): PeritextExpandPolicy {
	const expBefore =
		start.side === "start" || (start.side === "after" && start.itemId !== null && !isItemDeletedInIndex(index, start.itemId));
	const expAfter =
		end.side === "end" ||
		(end.itemId !== null && (end.side === "before" || isItemDeletedInIndex(index, end.itemId)));
	if (expBefore && expAfter) return "both";
	if (expAfter) return "after";
	if (expBefore) return "before";
	return "none";
}

/**
 * Resolve all active Peritext marks (compacted `base.marks` + active-epoch `markOps`) into
 * canonical sorted, merged, non-empty `CompactedMarkSpan[]` strictly within `[0, visibleLength]`.
 * Preserves explicit non-default `expand` policies across compaction boundaries.
 * Runs in O(M log M) time independent of document text length!
 */
export function resolveRichTextMarks(state: RichTextState): readonly CompactedMarkSpan[] {
	return resolveRichTextMarksInternal(state, false).marks;
}

/**
 * Resolve all active Peritext marks (compacted `base.marks` + `base.boundaryMarks` + active-epoch `markOps`) into
 * canonical sorted, merged, non-empty `CompactedMarkSpan[]` strictly within `[0, visibleLength]`.
 * When `computeBoundaries` is true (during `compactRichTextEpoch`), also computes any zero-width
 * `CompactedBoundaryMark[]` where shadowed marks remain active for freshly inserted characters.
 * Runs in O(M log M) time independent of document text length!
 */
function resolveRichTextMarksInternal(
	state: RichTextState,
	computeBoundaries: boolean
): Readonly<{
	marks: readonly CompactedMarkSpan[];
	boundaryMarks: readonly CompactedBoundaryMark[] | undefined;
}> {
	if (state.runs.length === 0 && state.markOps.length === 0) {
		return {
			marks: state.base.marks,
			boundaryMarks: computeBoundaries ? state.base.boundaryMarks : undefined,
		};
	}
	const index = getRuntimeIndex(state);
	const visLen = index.visibleLength;
	if (visLen === 0 && !computeBoundaries) {
		return { marks: Object.freeze([]), boundaryMarks: undefined };
	}

	interface ResolvedOp {
		readonly kind: "addMark" | "removeMark";
		readonly markType: RichTextMarkType;
		readonly start: number;
		readonly end: number;
		readonly attrs?: RichTextMarkAttrs;
		readonly expand: PeritextExpandPolicy;
	}

	interface ActiveMarkCell {
		readonly attrs?: RichTextMarkAttrs;
		readonly expand: PeritextExpandPolicy;
		readonly addStart: number;
		readonly addEnd: number;
		readonly rank: number;
	}

	const opsByType = new Map<RichTextMarkType, ResolvedOp[]>();
	const gapOpsByType = computeBoundaries ? new Map<RichTextMarkType, ResolvedOp[]>() : undefined;
	const extraGapCandidatesByType = computeBoundaries ? new Map<RichTextMarkType, Set<number>>() : undefined;
	const pushOp = (op: ResolvedOp): void => {
		if (op.start < op.end) {
			let list = opsByType.get(op.markType);
			if (list === undefined) {
				list = [];
				opsByType.set(op.markType, list);
			}
			list.push(op);
		}
		if (gapOpsByType !== undefined) {
			let extras = extraGapCandidatesByType!.get(op.markType);
			if (extras === undefined) {
				extras = new Set<number>();
				extraGapCandidatesByType!.set(op.markType, extras);
			}
			extras.add(op.start);
			extras.add(op.end);
			const expBefore = op.expand === "before" || op.expand === "both";
			const expAfter = op.expand === "after" || op.expand === "both";
			const covStart = expBefore ? op.start : op.start + 1;
			const covEnd = expAfter ? op.end : op.end - 1;
			if (covStart <= covEnd) {
				let gList = gapOpsByType.get(op.markType);
				if (gList === undefined) {
					gList = [];
					gapOpsByType.set(op.markType, gList);
				}
				gList.push(op);
			}
		}
	};

	// 1. Project compacted base marks in their preserved precedence order (`span.order ?? idx`) before active-epoch markOps.
	const baseLen = state.base.text.length;
	const orderedBaseMarks = state.base.marks
		.map((span, idx) => ({ span, idx, order: span.order ?? idx }))
		.sort((a, b) => (a.order !== b.order ? a.order - b.order : a.idx - b.idx));
	for (let i = 0; i < orderedBaseMarks.length; i += 1) {
		const span = orderedBaseMarks[i]!.span;
		if (span.start >= span.end || span.start >= baseLen) continue;
		const expand = span.expand ?? PERITEXT_DEFAULT_EXPAND[span.markType];
		const clampedEnd = Math.min(span.end, baseLen);
		const startAnchor: PeritextAnchor =
			expand === "before" || expand === "both"
				? span.start === 0
					? { side: "start", itemId: null }
					: { side: "after", itemId: ["", span.start - 1] }
				: { side: "before", itemId: ["", span.start] };
		const endAnchor: PeritextAnchor =
			expand === "after" || expand === "both"
				? clampedEnd >= baseLen
					? { side: "end", itemId: null }
					: { side: "before", itemId: ["", clampedEnd] }
				: { side: "after", itemId: ["", clampedEnd - 1] };
		const s = resolveAnchorToVisibleOffset(state, startAnchor);
		const e = resolveAnchorToVisibleOffset(state, endAnchor);
		if (s <= e) {
			pushOp({
				kind: "addMark",
				markType: span.markType,
				start: s,
				end: e,
				attrs: span.attrs,
				expand: inferEffectiveExpandPolicy(index, startAnchor, endAnchor),
			});
		}
	}

	// 1b. Project compacted zero-width boundary marks (preserved when shadowed marks remain active at insertion gaps).
	if (state.base.boundaryMarks !== undefined) {
		for (let i = 0; i < state.base.boundaryMarks.length; i += 1) {
			const bm = state.base.boundaryMarks[i]!;
			if (bm.pos > baseLen) continue;
			const startAnchor: PeritextAnchor =
				bm.pos === 0 ? { side: "start", itemId: null } : { side: "after", itemId: ["", bm.pos - 1] };
			const endAnchor: PeritextAnchor =
				bm.pos >= baseLen ? { side: "end", itemId: null } : { side: "before", itemId: ["", bm.pos] };
			const s = resolveAnchorToVisibleOffset(state, startAnchor);
			const e = resolveAnchorToVisibleOffset(state, endAnchor);
			if (s <= e) {
				pushOp({
					kind: bm.remove === true ? "removeMark" : "addMark",
					markType: bm.markType,
					start: s,
					end: e,
					...(bm.remove === true ? {} : { attrs: bm.attrs }),
					expand: inferEffectiveExpandPolicy(index, startAnchor, endAnchor),
				});
			}
		}
	}

	// 2. Apply active-epoch Peritext mark ops in canonical ascending `opId` order.
	for (let i = 0; i < state.markOps.length; i += 1) {
		const op = state.markOps[i]!;
		const s = resolveAnchorToVisibleOffset(state, op.start);
		const e = resolveAnchorToVisibleOffset(state, op.end);
		if (s <= e) {
			pushOp({
				kind: op.kind,
				markType: op.markType,
				start: s,
				end: e,
				attrs: op.attrs,
				expand: inferEffectiveExpandPolicy(index, op.start, op.end),
			});
		}
	}

	// 3. True O(M log M) sweep-line with max-heap by op precedence rank (zero O(M^2) inner loops!).
	const heapPush = (heap: number[], val: number): void => {
		let idx = heap.length;
		heap.push(val);
		while (idx > 0) {
			const parent = (idx - 1) >>> 1;
			if (heap[parent]! >= val) break;
			heap[idx] = heap[parent]!;
			idx = parent;
		}
		heap[idx] = val;
	};
	const heapPop = (heap: number[]): number => {
		const top = heap[0]!;
		const last = heap.pop()!;
		if (heap.length > 0) {
			let idx = 0;
			const half = heap.length >>> 1;
			while (idx < half) {
				let child = (idx << 1) + 1;
				const right = child + 1;
				if (right < heap.length && heap[right]! > heap[child]!) child = right;
				if (last >= heap[child]!) break;
				heap[idx] = heap[child]!;
				idx = child;
			}
			heap[idx] = last;
		}
		return top;
	};

	const result: CompactedMarkSpan[] = [];
	const spansByType = computeBoundaries
		? new Map<
				RichTextMarkType,
				readonly Readonly<{
					start: number;
					end: number;
					attrs?: RichTextMarkAttrs;
					effectiveExpand: PeritextExpandPolicy;
					rank: number;
				}>[]
			>()
		: undefined;
	for (const [markType, ops] of opsByType.entries()) {
		const defaultExpand = PERITEXT_DEFAULT_EXPAND[markType];
		const m = ops.length;
		const events: Array<{ readonly pos: number; readonly opIdx: number; readonly isStart: boolean }> = new Array(m * 2);
		for (let i = 0; i < m; i += 1) {
			const op = ops[i]!;
			events[i * 2] = { pos: op.start, opIdx: i, isStart: true };
			events[i * 2 + 1] = { pos: op.end, opIdx: i, isStart: false };
		}
		events.sort((a, b) => a.pos - b.pos);

		const addHeap: number[] = [];
		const uncondRemHeap: number[] = [];
		const expBeforeHeap: number[] = [];
		const expAfterHeap: number[] = [];
		const condRemByAttr = new Map<string, number[]>();
		const ended = new Uint8Array(m);

		const heapTopLive = (heap: number[]): number => {
			while (heap.length > 0 && ended[heap[0]!] === 1) {
				heapPop(heap);
			}
			return heap.length > 0 ? heap[0]! : -1;
		};

		const resolveTopCell = (
			survivingAddRank: number
		):
			| Readonly<{
					cell: ActiveMarkCell;
					anyExpBefore: boolean;
					anyExpAfter: boolean;
					topUncondRemIdx: number;
			  }>
			| undefined => {
			const topAddIdx = heapTopLive(addHeap);
			if (topAddIdx < 0) return undefined;
			const topUncondRemIdx = heapTopLive(uncondRemHeap);
			if (topUncondRemIdx > topAddIdx) return undefined;
			const topAdd = ops[topAddIdx]!;
			if (topAdd.attrs !== undefined) {
				const condHeap = condRemByAttr.get(markAttrsKey(topAdd.attrs));
				if (condHeap !== undefined && heapTopLive(condHeap) > topAddIdx) {
					return undefined;
				}
			}
			// For boolean marks (attrs === undefined), check whether ANY active addMark above topUncondRemIdx expands at boundaries!
			let anyExpBefore = topAdd.expand === "before" || topAdd.expand === "both";
			let anyExpAfter = topAdd.expand === "after" || topAdd.expand === "both";
			if (topAdd.attrs === undefined) {
				if (!anyExpBefore && (heapTopLive(expBeforeHeap) > topUncondRemIdx || survivingAddRank > topUncondRemIdx)) {
					anyExpBefore = true;
				}
				if (!anyExpAfter && heapTopLive(expAfterHeap) > topUncondRemIdx) {
					anyExpAfter = true;
				}
			}
			return {
				cell: { attrs: topAdd.attrs, expand: topAdd.expand, addStart: topAdd.start, addEnd: topAdd.end, rank: topAddIdx },
				anyExpBefore,
				anyExpAfter,
				topUncondRemIdx,
			};
		};

		interface PendingSpan {
			readonly start: number;
			readonly end: number;
			readonly attrs?: RichTextMarkAttrs;
			readonly effectiveExpand: PeritextExpandPolicy;
			readonly rank: number;
		}
		const typeSpans: PendingSpan[] = [];
		const emitMergedSpan = (
			spanStart: number,
			spanEnd: number,
			attrs: RichTextMarkAttrs | undefined,
			effBefore: boolean,
			effAfter: boolean,
			rank: number
		): void => {
			if (spanStart >= spanEnd) return;
			const effectiveExpand: PeritextExpandPolicy =
				effBefore && effAfter ? "both" : effAfter ? "after" : effBefore ? "before" : "none";
			typeSpans.push({ start: spanStart, end: spanEnd, attrs, effectiveExpand, rank });
		};

		let openStart = -1;
		let openAttrs: RichTextMarkAttrs | undefined;
		let openActive = false;
		let openEffBefore = false;
		let openEffAfter = false;
		let openRank = -1;

		let pendingStart = -1;
		let pendingResolved:
			| Readonly<{
					cell: ActiveMarkCell;
					anyExpBefore: boolean;
					anyExpAfter: boolean;
					topUncondRemIdx: number;
			  }>
			| undefined;

		const commitPendingInterval = (endPos: number, survivingAddRank: number): void => {
			if (pendingStart < 0 || pendingStart >= endPos) return;
			if (pendingResolved === undefined) {
				if (openActive && openStart < pendingStart) {
					emitMergedSpan(openStart, pendingStart, openAttrs, openEffBefore, openEffAfter, openRank);
				}
				openActive = false;
				openStart = -1;
				openAttrs = undefined;
				openRank = -1;
				return;
			}
			const { cell, anyExpBefore, anyExpAfter, topUncondRemIdx } = pendingResolved;
			const cellEffBefore = pendingStart > cell.addStart ? true : anyExpBefore;
			const cellEffAfter =
				endPos < cell.addEnd ||
				anyExpAfter ||
				(cell.attrs === undefined && survivingAddRank > topUncondRemIdx);
			// Only merge contiguous spans when attrs match, at least one side expands across the seam,
			// AND (for parameterized marks like link/comment) the rank matches so an older boundary is never promoted to a newer rank!
			if (
				openActive &&
				markAttrsEqual(openAttrs, cell.attrs) &&
				(openEffAfter || cellEffBefore) &&
				(cell.attrs === undefined || openRank === cell.rank)
			) {
				openEffAfter = cellEffAfter;
				if (cell.rank > openRank) openRank = cell.rank;
			} else {
				if (openActive && openStart < pendingStart) {
					emitMergedSpan(openStart, pendingStart, openAttrs, openEffBefore, openEffAfter, openRank);
				}
				openActive = true;
				openStart = pendingStart;
				openAttrs = cell.attrs;
				openEffBefore = cellEffBefore;
				openEffAfter = cellEffAfter;
				openRank = cell.rank;
			}
		};

		let evIdx = 0;
		while (evIdx < events.length) {
			const curPos = events[evIdx]!.pos;
			const batchStart = evIdx;
			while (evIdx < events.length && events[evIdx]!.pos === curPos) {
				const ev = events[evIdx]!;
				if (!ev.isStart) {
					ended[ev.opIdx] = 1;
				}
				evIdx += 1;
			}
			// Max rank of all addMarks active strictly across `curPos` (`op.start < curPos && op.end > curPos`).
			const survivingAddRank = heapTopLive(addHeap);
			commitPendingInterval(curPos, survivingAddRank);

			for (let k = batchStart; k < evIdx; k += 1) {
				const ev = events[k]!;
				if (!ev.isStart) continue;
				const op = ops[ev.opIdx]!;
				if (op.kind === "addMark") {
					heapPush(addHeap, ev.opIdx);
					if (op.attrs === undefined) {
						if (op.expand === "before" || op.expand === "both") heapPush(expBeforeHeap, ev.opIdx);
						if (op.expand === "after" || op.expand === "both") heapPush(expAfterHeap, ev.opIdx);
					}
				} else if (op.attrs === undefined) {
					heapPush(uncondRemHeap, ev.opIdx);
				} else {
					const attrKey = markAttrsKey(op.attrs);
					let h = condRemByAttr.get(attrKey);
					if (h === undefined) {
						h = [];
						condRemByAttr.set(attrKey, h);
					}
					heapPush(h, ev.opIdx);
				}
			}

			const nextPos = evIdx < events.length ? events[evIdx]!.pos : curPos;
			if (nextPos <= curPos) {
				if (openActive && openStart < curPos) {
					emitMergedSpan(openStart, curPos, openAttrs, openEffBefore, openEffAfter, openRank);
				}
				openActive = false;
				openStart = -1;
				openAttrs = undefined;
				openRank = -1;
				pendingStart = -1;
				pendingResolved = undefined;
				continue;
			}
			pendingStart = curPos;
			pendingResolved = resolveTopCell(survivingAddRank);
		}

		// Preserve dense precedence `order` ONLY when a span's precedence rank is inverted relative to sorted span order
		// (e.g. newer expanding-after left link adjacent to older expanding-before right link).
		let hasRankInversion = false;
		for (let i = 1; i < typeSpans.length; i += 1) {
			if (typeSpans[i]!.rank < typeSpans[i - 1]!.rank) {
				hasRankInversion = true;
				break;
			}
		}
		let normalizedOrder: Map<number, number> | undefined;
		if (hasRankInversion) {
			const uniqueRanks = Array.from(new Set(typeSpans.map((s) => s.rank))).sort((a, b) => a - b);
			normalizedOrder = new Map<number, number>();
			for (let i = 0; i < uniqueRanks.length; i += 1) normalizedOrder.set(uniqueRanks[i]!, i);
		}
		for (let i = 0; i < typeSpans.length; i += 1) {
			const sp = typeSpans[i]!;
			const ord = normalizedOrder !== undefined ? normalizedOrder.get(sp.rank) : undefined;
			result.push(
				Object.freeze({
					start: sp.start,
					end: sp.end,
					markType,
					...(sp.attrs !== undefined ? { attrs: sp.attrs } : {}),
					...(sp.effectiveExpand !== defaultExpand ? { expand: sp.effectiveExpand } : {}),
					...(ord !== undefined ? { order: ord } : {}),
				})
			);
		}
		if (spansByType !== undefined) {
			spansByType.set(markType, typeSpans);
		}
	}

	// Compute shadowed zero-width boundary marks ONLY during hard epoch compaction (O(M log M) sweep per markType).
	let boundaryMarks: CompactedBoundaryMark[] | undefined;
	if (gapOpsByType !== undefined && gapOpsByType.size > 0) {
		const emittedBoundaries: CompactedBoundaryMark[] = [];
		for (const [markType, gOps] of gapOpsByType.entries()) {
			const m = gOps.length;
			const gapEvents: Array<{ readonly pos: number; readonly opIdx: number; readonly isStart: boolean }> = new Array(m * 2);
			const candidateSet = new Set<number>();
			for (let i = 0; i < m; i += 1) {
				const op = gOps[i]!;
				const expBefore = op.expand === "before" || op.expand === "both";
				const expAfter = op.expand === "after" || op.expand === "both";
				const covStart = expBefore ? op.start : op.start + 1;
				const covEnd = expAfter ? op.end : op.end - 1;
				gapEvents[i * 2] = { pos: covStart, opIdx: i, isStart: true };
				gapEvents[i * 2 + 1] = { pos: covEnd + 1, opIdx: i, isStart: false };
				candidateSet.add(op.start);
				candidateSet.add(op.end);
				candidateSet.add(covStart);
				candidateSet.add(covEnd);
			}
			const extraCands = extraGapCandidatesByType?.get(markType);
			if (extraCands !== undefined) {
				for (const pos of extraCands) candidateSet.add(pos);
			}
			const visSpans = spansByType?.get(markType) ?? [];
			const endSpanAt = new Map<number, (typeof visSpans)[number]>();
			const startSpanAt = new Map<number, (typeof visSpans)[number]>();
			for (let i = 0; i < visSpans.length; i += 1) {
				const sp = visSpans[i]!;
				endSpanAt.set(sp.end, sp);
				startSpanAt.set(sp.start, sp);
				candidateSet.add(sp.start);
				candidateSet.add(sp.end);
			}
			gapEvents.sort((a, b) => a.pos - b.pos);
			const candidates = Array.from(candidateSet).filter((p) => p >= 0 && p <= visLen).sort((a, b) => a - b);

			const gAddHeap: number[] = [];
			const gUncondRemHeap: number[] = [];
			const gCondRemByAttr = new Map<string, number[]>();
			const gEnded = new Uint8Array(m);
			const gTopLive = (heap: number[]): number => {
				while (heap.length > 0 && gEnded[heap[0]!] === 1) heapPop(heap);
				return heap.length > 0 ? heap[0]! : -1;
			};

			let geIdx = 0;
			let spScan = 0;
			for (let c = 0; c < candidates.length; c += 1) {
				const pos = candidates[c]!;
				while (geIdx < gapEvents.length && gapEvents[geIdx]!.pos <= pos) {
					const ev = gapEvents[geIdx]!;
					if (ev.isStart) {
						const op = gOps[ev.opIdx]!;
						if (op.kind === "addMark") {
							heapPush(gAddHeap, ev.opIdx);
						} else if (op.attrs === undefined) {
							heapPush(gUncondRemHeap, ev.opIdx);
						} else {
							const k = markAttrsKey(op.attrs);
							let h = gCondRemByAttr.get(k);
							if (h === undefined) {
								h = [];
								gCondRemByAttr.set(k, h);
							}
							heapPush(h, ev.opIdx);
						}
					} else {
						gEnded[ev.opIdx] = 1;
					}
					geIdx += 1;
				}
				const topAddIdx = gTopLive(gAddHeap);
				const topUncond = gTopLive(gUncondRemHeap);
				let topAdd: ResolvedOp | undefined;
				if (topAddIdx >= 0 && topUncond <= topAddIdx) {
					const cand = gOps[topAddIdx]!;
					let suppressedByCond = false;
					if (cand.attrs !== undefined) {
						const ch = gCondRemByAttr.get(markAttrsKey(cand.attrs));
						if (ch !== undefined && gTopLive(ch) > topAddIdx) {
							suppressedByCond = true;
						}
					}
					if (!suppressedByCond) {
						topAdd = cand;
					}
				}

				// Determine what compacted visible spans alone produce at insertion gap `pos`.
				while (spScan < visSpans.length && visSpans[spScan]!.end <= pos) spScan += 1;
				let spanWinner: (typeof visSpans)[number] | undefined;
				if (spScan < visSpans.length && visSpans[spScan]!.start < pos && pos < visSpans[spScan]!.end) {
					spanWinner = visSpans[spScan]!;
				} else {
					const leftSp = endSpanAt.get(pos);
					const rightSp = startSpanAt.get(pos);
					const leftCovers =
						leftSp !== undefined && (leftSp.effectiveExpand === "after" || leftSp.effectiveExpand === "both");
					const rightCovers =
						rightSp !== undefined && (rightSp.effectiveExpand === "before" || rightSp.effectiveExpand === "both");
					if (leftCovers && rightCovers) {
						spanWinner = leftSp!.rank > rightSp!.rank ? leftSp : rightSp;
					} else if (leftCovers) {
						spanWinner = leftSp;
					} else if (rightCovers) {
						spanWinner = rightSp;
					}
				}

				if (topAdd === undefined) {
					if (spanWinner !== undefined) {
						emittedBoundaries.push(
							Object.freeze({
								pos,
								markType,
								remove: true as const,
							})
						);
					}
				} else if (spanWinner === undefined || !markAttrsEqual(spanWinner.attrs, topAdd.attrs)) {
					emittedBoundaries.push(
						Object.freeze({
							pos,
							markType,
							...(topAdd.attrs !== undefined ? { attrs: topAdd.attrs } : {}),
						})
					);
				}
			}
		}
		if (emittedBoundaries.length > 0) {
			emittedBoundaries.sort((a, b) => {
				if (a.pos !== b.pos) return a.pos - b.pos;
				if (a.markType < b.markType) return -1;
				if (a.markType > b.markType) return 1;
				const ak = markAttrsKey(a.attrs);
				const bk = markAttrsKey(b.attrs);
				return ak < bk ? -1 : ak > bk ? 1 : 0;
			});
			boundaryMarks = emittedBoundaries;
		}
	}

	result.sort((a, b) => {
		if (a.start !== b.start) return a.start - b.start;
		if (a.end !== b.end) return a.end - b.end;
		if (a.markType < b.markType) return -1;
		if (a.markType > b.markType) return 1;
		const ak = markAttrsKey(a.attrs);
		const bk = markAttrsKey(b.attrs);
		if (ak !== bk) return ak < bk ? -1 : 1;
		const ae = a.expand ?? "";
		const be = b.expand ?? "";
		return ae < be ? -1 : ae > be ? 1 : 0;
	});
	return {
		marks: Object.freeze(result),
		boundaryMarks: boundaryMarks !== undefined ? Object.freeze(boundaryMarks) : undefined,
	};
}

/** Compute compact author-interned run-length surviving item map during hard epoch compaction (0 tombstones). */
function computePrevBaseRemap(state: RichTextState, newVisibleLen: number): RichTextPrevRemap | undefined {
	if (state.runs.length === 0) return undefined;
	const authorToIdx = new Map<string, number>();
	const authors: string[] = [];
	const spans: RichTextBaseRemapSpan[] = [];
	let visOffset = 0;
	for (let i = 0; i < state.runs.length; i += 1) {
		const run = state.runs[i]!;
		if (run.deleted) continue;
		const author = run.id[0];
		let authorIdx = authorToIdx.get(author);
		if (authorIdx === undefined) {
			authorIdx = authors.length;
			authors.push(author);
			authorToIdx.set(author, authorIdx);
		}
		const oldStart = run.id[1];
		const newStart = visOffset;
		const len = run.len;
		const prev = spans.length > 0 ? spans[spans.length - 1] : undefined;
		if (
			prev !== undefined &&
			prev[0] === authorIdx &&
			prev[1] + prev[3] === oldStart &&
			prev[2] + prev[3] === newStart
		) {
			spans[spans.length - 1] = Object.freeze([prev[0], prev[1], prev[2], prev[3] + len] as const);
		} else {
			spans.push(Object.freeze([authorIdx, oldStart, newStart, len] as const));
		}
		visOffset += run.len;
	}
	// Omit remap when it is the exact identity map over the entire base text (zero surviving non-base runs).
	if (
		spans.length === 1 &&
		authors[spans[0]![0]] === "" &&
		spans[0]![1] === 0 &&
		spans[0]![2] === 0 &&
		spans[0]![3] === state.base.text.length &&
		spans[0]![3] === newVisibleLen
	) {
		return undefined;
	}
	return Object.freeze({
		authors: Object.freeze(authors),
		spans: Object.freeze(spans),
	});
}

/**
 * Hard Epoch Compaction (`compactEpoch`):
 * Flattens all non-deleted YATA runs and active Peritext marks into clean `base.text` + canonical
 * merged `base.marks`, discarding 100% of tombstones and resetting active-epoch item/mark tables!
 */
export function compactRichTextEpoch(state: RichTextState): RichTextState {
	const visibleText = getRichTextVisibleText(state);
	if (visibleText.length > RICHTEXT_LIMITS.maxTotalRunChars) {
		throw new TypeError("rich text maxTotalRunChars exceeded on epoch compaction");
	}
	const { marks: compactedMarks, boundaryMarks } = resolveRichTextMarksInternal(state, true);
	let compactedAttrChars = 0;
	for (let i = 0; i < compactedMarks.length; i += 1) {
		compactedAttrChars += markAttrsCharLength(compactedMarks[i]!.attrs);
	}
	if (boundaryMarks !== undefined) {
		for (let i = 0; i < boundaryMarks.length; i += 1) {
			compactedAttrChars += markAttrsCharLength(boundaryMarks[i]!.attrs);
		}
	}
	if (compactedAttrChars > RICHTEXT_LIMITS.maxTotalMarkAttrChars) {
		throw new TypeError("rich text maxTotalMarkAttrChars exceeded on epoch compaction");
	}
	const prevBaseRemap = computePrevBaseRemap(state, visibleText.length);
	const nextEpoch = state.epoch + 1;
	const base: RichTextBaseSnapshot = Object.freeze({
		epoch: nextEpoch,
		text: visibleText,
		marks: compactedMarks,
		...(boundaryMarks !== undefined ? { boundaryMarks } : {}),
		...(prevBaseRemap !== undefined ? { prevBaseRemap } : {}),
	});
	return Object.freeze({
		version: 1 as const,
		epoch: nextEpoch,
		base,
		runs: Object.freeze([]),
		markOps: Object.freeze([]),
		maxLamport: state.maxLamport,
	});
}

/**
 * Bijectively namespace a non-base author from an earlier epoch (`<baseAuthor>\u001fe<sourceEpoch>`).
 * Because fresh authors are capped at `maxFreshAuthorBytes` (96 B) with no `\u001f`, this mapping is
 * strictly collision-free and never truncates any valid author identifier.
 */
function namespaceDisplacedAuthor(author: string, sourceEpoch: number): string {
	if (author.length === 0) return "";
	if (author.includes(DISPLACED_AUTHOR_SEP)) return author;
	return `${author}${DISPLACED_AUTHOR_SEP}e${sourceEpoch}`;
}

function namespaceDisplacedItemId(id: RichTextItemId | null, sourceEpoch: number): RichTextItemId | null {
	if (id === null || id[0].length === 0) return id;
	return Object.freeze([namespaceDisplacedAuthor(id[0], sourceEpoch), id[1]] as const);
}

function namespaceDisplacedOpId(opId: RichTextOpId, sourceEpoch: number): RichTextOpId {
	return Object.freeze([opId[0], namespaceDisplacedAuthor(opId[1], sourceEpoch), opId[2]] as const);
}

/** Weakly cached index of `RichTextPrevRemap` spans grouped by author and sorted by ascending `oldStart` (O(S log S) build, O(log K) query). */
const prevRemapIndexCache = new WeakMap<RichTextPrevRemap, ReadonlyMap<string, readonly RichTextBaseRemapSpan[]>>();

function getPrevRemapByAuthor(remap: RichTextPrevRemap): ReadonlyMap<string, readonly RichTextBaseRemapSpan[]> {
	const cached = prevRemapIndexCache.get(remap);
	if (cached !== undefined) return cached;
	const grouped = new Map<string, RichTextBaseRemapSpan[]>();
	const spans = remap.spans;
	for (let i = 0; i < spans.length; i += 1) {
		const sp = spans[i]!;
		const author = remap.authors[sp[0]]!;
		let list = grouped.get(author);
		if (list === undefined) {
			list = [];
			grouped.set(author, list);
		}
		list.push(sp);
	}
	for (const list of grouped.values()) {
		if (list.length > 1) {
			list.sort((a, b) => a[1] - b[1]);
		}
	}
	prevRemapIndexCache.set(remap, grouped);
	return grouped;
}

/** Translate an epoch-(E-1) item coordinate `[author, oldIdx]` through `prevBaseRemap` in O(log K) time.
 * For deleted base coordinates, `deletedBias` shrinks inward (`"right"` -> next surviving base start, `"left"` -> previous surviving base end)
 * so displaced mark ranges never bleed onto unrelated inserted characters! */
function translatePrevItemPoint(
	targetState: RichTextState,
	author: string,
	oldIdx: number,
	srcEpoch: number,
	deletedBias: "left" | "right" = "right"
): Readonly<{ exact: boolean; newIdx: number }> | null {
	const baseLen = targetState.base.text.length;
	const remap = targetState.base.prevBaseRemap;
	if (srcEpoch !== targetState.epoch - 1) {
		// Remap history for epochs >= 2 cuts ago has been retired; coordinates cannot be reliably matched.
		return null;
	}
	if (remap === undefined) {
		// Exact base identity map: only `author === ""` survived at identical indices; zero non-base items survived.
		if (author === "") {
			return { exact: oldIdx >= 0 && oldIdx < baseLen, newIdx: Math.max(0, Math.min(oldIdx, baseLen)) };
		}
		return null;
	}
	const list = getPrevRemapByAuthor(remap).get(author);
	if (list === undefined || list.length === 0) {
		return author === "" ? { exact: false, newIdx: 0 } : null;
	}
	// Binary search on `list` sorted by ascending `oldStart` for the first span with `oldStart + len > oldIdx`.
	let lo = 0;
	let hi = list.length;
	while (lo < hi) {
		const mid = (lo + hi) >>> 1;
		const sp = list[mid]!;
		if (sp[1] + sp[3] <= oldIdx) {
			lo = mid + 1;
		} else {
			hi = mid;
		}
	}
	if (lo < list.length) {
		const sp = list[lo]!;
		if (oldIdx >= sp[1] && oldIdx < sp[1] + sp[3]) {
			return { exact: true, newIdx: sp[2] + (oldIdx - sp[1]) };
		}
		if (author === "") {
			if (deletedBias === "left") {
				if (lo > 0) {
					const prev = list[lo - 1]!;
					return { exact: false, newIdx: Math.min(prev[2] + prev[3], baseLen) };
				}
				return { exact: false, newIdx: 0 };
			}
			return { exact: false, newIdx: Math.min(sp[2], baseLen) };
		}
		// Non-base author sequence numbers are NOT in document order; never approximate with another run by the same author!
		return null;
	}
	if (author === "") {
		const last = list[list.length - 1]!;
		return { exact: false, newIdx: Math.min(last[2] + last[3], baseLen) };
	}
	return null;
}

/** Translate an epoch-(E-1) item slice `[author, oldStart, len]` through `prevBaseRemap` in O(log K + matches) time. */
function translatePrevItemRange(
	targetState: RichTextState,
	author: string,
	oldStart: number,
	len: number,
	srcEpoch: number
): readonly RichTextDeleteTarget[] {
	const baseText = targetState.base.text;
	const baseLen = baseText.length;
	if (baseLen === 0 || len <= 0) return Object.freeze([]);
	const remap = targetState.base.prevBaseRemap;
	// For stale targets from >= 2 epochs ago (`srcEpoch < targetState.epoch - 1`), `prevBaseRemap` for that epoch
	// has been retired; return empty rather than guessing offsets and deleting unrelated surviving text!
	if (srcEpoch !== targetState.epoch - 1) {
		return Object.freeze([]);
	}
	if (remap === undefined) {
		// Exact identity map over old base only: any non-base item from epoch E-1 was already deleted before compaction!
		if (author !== "") return Object.freeze([]);
		if (oldStart >= baseLen) return Object.freeze([]);
		const start = alignOffsetToCodePointBoundary(baseText, oldStart);
		const end = alignRangeEndToCodePointBoundary(baseText, start, oldStart + len);
		return start < end ? Object.freeze([Object.freeze(["", start, end - start] as const)]) : Object.freeze([]);
	}
	const list = getPrevRemapByAuthor(remap).get(author);
	if (list === undefined || list.length === 0) return Object.freeze([]);
	const oldEnd = oldStart + len;
	// Binary search for the first span with `oldStart + len > targetOldStart`.
	let lo = 0;
	let hi = list.length;
	while (lo < hi) {
		const mid = (lo + hi) >>> 1;
		const sp = list[mid]!;
		if (sp[1] + sp[3] <= oldStart) {
			lo = mid + 1;
		} else {
			hi = mid;
		}
	}
	const out: RichTextDeleteTarget[] = [];
	for (let i = lo; i < list.length; i += 1) {
		const [, rOldStart, rNewStart, rLen] = list[i]!;
		if (rOldStart >= oldEnd) break;
		const rOldEnd = rOldStart + rLen;
		const overlapStart = Math.max(oldStart, rOldStart);
		const overlapEnd = Math.min(oldEnd, rOldEnd);
		const rawNewStart = rNewStart + (overlapStart - rOldStart);
		const rawNewEnd = rNewStart + (overlapEnd - rOldStart);
		const start = alignOffsetToCodePointBoundary(baseText, rawNewStart);
		const end = alignRangeEndToCodePointBoundary(baseText, start, rawNewEnd);
		if (start < end) {
			out.push(Object.freeze(["", start, end - start] as const));
		}
	}
	return Object.freeze(out);
}

/** Attempt to resolve one insert origin without using blind fallback offsets (`resolved: false` means unmapped). */
function resolveExactInsertOrigin(
	targetState: RichTextState,
	rawOrigin: RichTextItemId | null,
	srcEpoch: number,
	side: "left" | "right"
): Readonly<{ resolved: boolean; id: RichTextItemId | null }> {
	if (rawOrigin === null) return { resolved: true, id: null };
	const baseText = targetState.base.text;
	const baseLen = baseText.length;
	if (rawOrigin[0] !== "") {
		const nsOrigin = namespaceDisplacedItemId(rawOrigin, srcEpoch);
		if (hasLiveActiveItem(targetState, nsOrigin)) return { resolved: true, id: nsOrigin };
	}
	const translated = translatePrevItemPoint(targetState, rawOrigin[0], rawOrigin[1], srcEpoch);
	if (translated !== null && translated.exact) {
		if (baseLen === 0) return { resolved: true, id: null };
		if (side === "left") {
			const alignedPoint = alignOffsetToCodePointBoundary(baseText, Math.min(translated.newIdx + 1, baseLen));
			return { resolved: true, id: alignedPoint > 0 ? Object.freeze(["", alignedPoint - 1] as const) : null };
		}
		const alignedPoint = alignOffsetToCodePointBoundary(baseText, translated.newIdx);
		return { resolved: true, id: alignedPoint < baseLen ? Object.freeze(["", alignedPoint] as const) : null };
	}
	return { resolved: false, id: null };
}

/**
 * Rebase `(originLeft, originRight)` together as a strictly ordered, valid YATA interval (`originLeft < originRight`)
 * using ONLY live rebased items from the same offline source or immutable `targetState.base` coordinates
 * (NEVER unrelated concurrent active runs, preserving 100% delivery-order-independent convergence!).
 */
function rebaseInsertOriginPair(
	targetState: RichTextState,
	rawLeft: RichTextItemId | null,
	rawRight: RichTextItemId | null,
	srcEpoch: number,
	fallbackPos: number
): Readonly<{ originLeft: RichTextItemId | null; originRight: RichTextItemId | null }> {
	const baseLen = targetState.base.text.length;
	const resLeft = resolveExactInsertOrigin(targetState, rawLeft, srcEpoch, "left");
	const resRight = resolveExactInsertOrigin(targetState, rawRight, srcEpoch, "right");
	let originLeft: RichTextItemId | null;
	let originRight: RichTextItemId | null;

	const immutableBasePred = (id: RichTextItemId | null): RichTextItemId | null => {
		if (id === null) return baseLen > 0 ? Object.freeze(["", baseLen - 1] as const) : null;
		if (id[0] === "") return id[1] > 0 ? Object.freeze(["", id[1] - 1] as const) : null;
		const index = getRuntimeIndex(targetState);
		const runIdx = findRunContainingIndexed(index, id);
		if (runIdx >= 0) {
			const run = index.effectiveRuns[runIdx]!;
			const off = id[1] - run.id[1];
			if (off > 0) return Object.freeze([run.id[0], run.id[1] + off - 1] as const);
			return run.originLeft;
		}
		return fallbackPos > 0 && baseLen > 0 ? Object.freeze(["", Math.min(fallbackPos, baseLen) - 1] as const) : null;
	};
	const immutableBaseSucc = (id: RichTextItemId | null): RichTextItemId | null => {
		if (id === null) return baseLen > 0 ? Object.freeze(["", 0] as const) : null;
		if (id[0] === "") return id[1] + 1 < baseLen ? Object.freeze(["", id[1] + 1] as const) : null;
		const index = getRuntimeIndex(targetState);
		const runIdx = findRunContainingIndexed(index, id);
		if (runIdx >= 0) {
			// Always return the run's immutable `originRight` (never peek into later coalesced characters in `run`, which depend on delivery order!).
			return index.effectiveRuns[runIdx]!.originRight;
		}
		return fallbackPos < baseLen ? Object.freeze(["", fallbackPos] as const) : null;
	};

	if (resLeft.resolved && resRight.resolved) {
		originLeft = resLeft.id;
		originRight = resRight.id;
	} else if (resRight.resolved && !resLeft.resolved) {
		originRight = resRight.id;
		originLeft = immutableBasePred(originRight);
	} else if (resLeft.resolved && !resRight.resolved) {
		originLeft = resLeft.id;
		originRight = immutableBaseSucc(originLeft);
	} else {
		originLeft = fallbackPos > 0 && baseLen > 0 ? Object.freeze(["", Math.min(fallbackPos, baseLen) - 1] as const) : null;
		originRight = fallbackPos < baseLen ? Object.freeze(["", fallbackPos] as const) : null;
	}

	// Enforce strict YATA document-order invariant (`originLeft < originRight`) without referencing concurrent epoch runs!
	if (originLeft !== null && originRight !== null) {
		if (originLeft[0] === "" && originRight[0] === "") {
			if (originLeft[1] >= originRight[1]) {
				originLeft = originRight[1] > 0 ? Object.freeze(["", originRight[1] - 1] as const) : null;
			}
		} else {
			const index = getRuntimeIndex(targetState);
			const lRun = findRunContainingIndexed(index, originLeft);
			const rRun = findRunContainingIndexed(index, originRight);
			if (lRun >= 0 && rRun >= 0) {
				const lOff = originLeft[1] - index.effectiveRuns[lRun]!.id[1];
				const rOff = originRight[1] - index.effectiveRuns[rRun]!.id[1];
				if (lRun > rRun || (lRun === rRun && lOff >= rOff)) {
					originLeft = immutableBasePred(originRight);
				}
			}
		}
	}

	// Enforce the Isolated Base-Gap Invariant: NO rebased insert may straddle any compacted base character `b_k`,
	// because compaction flattens concurrent prior-epoch items into a linear base chain (`b_k.originLeft = b_{k-1}`).
	// Keeping every insert confined to a single adjacent base gap `(b_{k-1}, b_k)` guarantees 100% YATA convergence!
	const isLeftBaseOrNull = originLeft === null || originLeft[0] === "";
	const isRightBaseOrNull = originRight === null || originRight[0] === "";
	if (isLeftBaseOrNull && isRightBaseOrNull) {
		const leftBase = originLeft === null ? -1 : originLeft[1];
		const rightBase = originRight === null ? baseLen : originRight[1];
		if (rightBase !== leftBase + 1) {
			if (originLeft !== null) {
				originRight = leftBase + 1 < baseLen ? Object.freeze(["", leftBase + 1] as const) : null;
			} else if (originRight !== null) {
				originLeft = rightBase > 0 ? Object.freeze(["", rightBase - 1] as const) : null;
			} else if (baseLen > 0) {
				originRight = Object.freeze(["", 0] as const);
			}
		}
	} else {
		if (!isLeftBaseOrNull && isRightBaseOrNull) {
			const gapK = getActiveBaseGap(targetState, originLeft!, fallbackPos);
			const rightBase = originRight === null ? baseLen : originRight[1];
			if (rightBase !== gapK) {
				originRight = gapK < baseLen ? Object.freeze(["", gapK] as const) : null;
			}
		} else if (isLeftBaseOrNull && !isRightBaseOrNull) {
			const gapK = getActiveBaseGap(targetState, originRight!, fallbackPos);
			const leftBase = originLeft === null ? -1 : originLeft[1];
			if (leftBase !== gapK - 1) {
				originLeft = gapK > 0 ? Object.freeze(["", gapK - 1] as const) : null;
			}
		} else {
			const gapL = getActiveBaseGap(targetState, originLeft!, fallbackPos);
			const gapR = getActiveBaseGap(targetState, originRight!, fallbackPos);
			if (gapL !== gapR) {
				originRight = gapL < baseLen ? Object.freeze(["", gapL] as const) : null;
			}
		}
	}
	return { originLeft, originRight };
}

/** Return the immutable compacted base gap index `k ∈ [0, baseLen]` containing active run `id` (between `b_{k-1}` and `b_k`). */
function getActiveBaseGap(targetState: RichTextState, id: RichTextItemId, fallbackPos: number): number {
	const baseLen = targetState.base.text.length;
	const index = getRuntimeIndex(targetState);
	const r = findRunContainingIndexed(index, id);
	if (r < 0) return fallbackPos;
	const baseRunIndices = index.byAuthor.get("");
	if (baseRunIndices === undefined || baseRunIndices.length === 0) return baseLen;
	let lo = 0;
	let hi = baseRunIndices.length;
	while (lo < hi) {
		const mid = (lo + hi) >>> 1;
		if (baseRunIndices[mid]! <= r) lo = mid + 1;
		else hi = mid;
	}
	return lo < baseRunIndices.length ? index.effectiveRuns[baseRunIndices[lo]!]!.id[1] : baseLen;
}

interface CoveredTargetSurvival {
	readonly provided: boolean;
	readonly minBase: number | null;
	readonly maxBaseEnd: number | null;
	readonly firstActive: RichTextItemId | null;
	readonly lastActive: RichTextItemId | null;
	readonly hasSurvivor: boolean;
}

/** Check whether a non-base author has any active-epoch run (live OR tombstoned, monotone within the epoch) in `state.runs`. */
function hasAnyLiveAuthorRun(state: RichTextState, author: string): boolean {
	if (author === "") return false;
	const index = getRuntimeIndex(state);
	const list = index.byAuthor.get(author);
	return list !== undefined && list.length > 0;
}

/** Compare two live item IDs by their exact YATA sequence order in `state` (< 0 if a precedes b). */
function compareItemOrderInState(state: RichTextState, a: RichTextItemId, b: RichTextItemId): number {
	const index = getRuntimeIndex(state);
	const runA = findRunContainingIndexed(index, a);
	const runB = findRunContainingIndexed(index, b);
	if (runA !== runB) return runA - runB;
	return a[1] - b[1];
}

/** Inspect `coveredTargets` in O(T log S + T log K) to find surviving base bounds AND surviving rebased active items. */
function inspectCoveredTargets(
	targetState: RichTextState,
	coveredTargets: readonly RichTextDeleteTarget[] | undefined,
	srcEpoch: number
): CoveredTargetSurvival {
	if (coveredTargets === undefined || coveredTargets.length === 0) {
		return {
			provided: false,
			minBase: null,
			maxBaseEnd: null,
			firstActive: null,
			lastActive: null,
			hasSurvivor: false,
		};
	}
	let minBase = Infinity;
	let maxBaseEnd = -1;
	let firstActive: RichTextItemId | null = null;
	let firstActiveRunIdx = Infinity;
	let firstActiveOffset = Infinity;
	let lastActive: RichTextItemId | null = null;
	let lastActiveRunIdx = -1;
	let lastActiveOffset = -1;
	let index: RichTextRuntimeIndex | undefined;

	for (let i = 0; i < coveredTargets.length; i += 1) {
		const [author, startSeq, len] = coveredTargets[i]!;
		if (len <= 0) continue;
		const matches = translatePrevItemRange(targetState, author, startSeq, len, srcEpoch);
		for (let m = 0; m < matches.length; m += 1) {
			const match = matches[m]!;
			const bStart = match[1];
			const bEnd = match[1] + match[2];
			if (bStart < minBase) minBase = bStart;
			if (bEnd > maxBaseEnd) maxBaseEnd = bEnd;
		}
		if (author !== "") {
			const nsAuthor = namespaceDisplacedAuthor(author, srcEpoch);
			index ??= getRuntimeIndex(targetState);
			const list = index.byAuthor.get(nsAuthor);
			if (list !== undefined && list.length > 0) {
				const endSeq = startSeq + len;
				const runs = index.effectiveRuns;
				let lo = 0;
				let hi = list.length;
				while (lo < hi) {
					const mid = (lo + hi) >>> 1;
					const run = runs[list[mid]!]!;
					if (run.id[1] + run.len <= startSeq) lo = mid + 1;
					else hi = mid;
				}
				for (let k = lo; k < list.length; k += 1) {
					const runIdx = list[k]!;
					const run = runs[runIdx]!;
					if (run.id[1] >= endSeq) break;
					// Include active-epoch tombstoned runs (monotone within an epoch!) so concurrent deletions
					// cannot make displaced mark admission depend on delivery order!
					const ovStart = Math.max(startSeq, run.id[1]);
					const ovEnd = Math.min(endSeq, run.id[1] + run.len);
					if (ovStart >= ovEnd) continue;
					const offFirst = ovStart - run.id[1];
					const offLast = ovEnd - 1 - run.id[1];
					if (runIdx < firstActiveRunIdx || (runIdx === firstActiveRunIdx && offFirst < firstActiveOffset)) {
						firstActiveRunIdx = runIdx;
						firstActiveOffset = offFirst;
						firstActive = Object.freeze([nsAuthor, ovStart] as const);
					}
					if (runIdx > lastActiveRunIdx || (runIdx === lastActiveRunIdx && offLast > lastActiveOffset)) {
						lastActiveRunIdx = runIdx;
						lastActiveOffset = offLast;
						lastActive = Object.freeze([nsAuthor, ovEnd - 1] as const);
					}
				}
			}
		}
	}
	const resolvedMinBase = minBase <= maxBaseEnd ? minBase : null;
	const resolvedMaxBaseEnd = minBase <= maxBaseEnd ? maxBaseEnd : null;
	return {
		provided: true,
		minBase: resolvedMinBase,
		maxBaseEnd: resolvedMaxBaseEnd,
		firstActive,
		lastActive,
		hasSurvivor: resolvedMinBase !== null || firstActive !== null,
	};
}

/** Collect tombstoned non-base runs sitting strictly before visible offset 0 and/or strictly after visible end `visLen`. */
function collectBoundaryDeletedNonBaseRuns(
	state: RichTextState,
	includeLeading: boolean,
	includeTrailing: boolean
): readonly RichTextDeleteTarget[] | undefined {
	if ((!includeLeading && !includeTrailing) || state.runs.length === 0) return undefined;
	const index = getRuntimeIndex(state);
	const runs = index.effectiveRuns;
	const out: RichTextDeleteTarget[] = [];
	if (includeLeading) {
		for (let i = 0; i < runs.length; i += 1) {
			const run = runs[i]!;
			if (!run.deleted) break;
			if (run.id[0] !== "") {
				out.push(Object.freeze([run.id[0], run.id[1], run.len] as const));
			}
		}
	}
	if (includeTrailing) {
		const trailing: RichTextDeleteTarget[] = [];
		for (let i = runs.length - 1; i >= 0; i -= 1) {
			const run = runs[i]!;
			if (!run.deleted) break;
			if (run.id[0] !== "") {
				trailing.push(Object.freeze([run.id[0], run.id[1], run.len] as const));
			}
		}
		for (let i = trailing.length - 1; i >= 0; i -= 1) {
			out.push(trailing[i]!);
		}
	}
	return out.length > 0 ? Object.freeze(out) : undefined;
}

/** Return the highest/lowest uncovered `newIdx` (or -1) inside compacted span `[oldStart, oldStart + effLen)` after subtracting `observedDeletes`. */
function findUncoveredSpanEdge(
	author: string,
	oldStart: number,
	newStart: number,
	effLen: number,
	observedDeletes: readonly RichTextDeleteTarget[] | undefined,
	side: "first" | "last"
): number {
	if (effLen <= 0) return -1;
	if (observedDeletes === undefined || observedDeletes.length === 0) {
		return side === "first" ? newStart : newStart + effLen;
	}
	const oldEnd = oldStart + effLen;
	const coveredIntervals: Array<readonly [number, number]> = [];
	for (let i = 0; i < observedDeletes.length; i += 1) {
		const [obsAuthor, obsStart, obsLen] = observedDeletes[i]!;
		if (obsAuthor !== author) continue;
		const ovStart = Math.max(oldStart, obsStart);
		const ovEnd = Math.min(oldEnd, obsStart + obsLen);
		if (ovStart < ovEnd) coveredIntervals.push([ovStart, ovEnd]);
	}
	if (coveredIntervals.length === 0) {
		return side === "first" ? newStart : newStart + effLen;
	}
	coveredIntervals.sort((a, b) => a[0] - b[0]);
	if (side === "first") {
		let cur = oldStart;
		for (let i = 0; i < coveredIntervals.length; i += 1) {
			const [s, e] = coveredIntervals[i]!;
			if (s > cur) return newStart + (cur - oldStart);
			if (e > cur) cur = e;
		}
		return cur < oldEnd ? newStart + (cur - oldStart) : -1;
	}
	let cur = oldEnd;
	for (let i = coveredIntervals.length - 1; i >= 0; i -= 1) {
		const [s, e] = coveredIntervals[i]!;
		if (e < cur) return newStart + (cur - oldStart);
		if (s < cur) cur = s;
	}
	return cur > oldStart ? newStart + (cur - oldStart) : -1;
}

/**
 * Find the end index `k ∈ [0, pos]` of the rightmost compacted non-base (`author !== ""`) span strictly before `pos`
 * that was NOT already observed & deleted by the offline author (`observedDeletes`).
 * Returns `0` when all preceding characters were source-epoch base or already-observed deletions.
 */
function findLastCompactedNonBaseEndBefore(
	targetState: RichTextState,
	srcEpoch: number,
	pos: number,
	observedDeletes?: readonly RichTextDeleteTarget[]
): number {
	if (pos <= 0) return 0;
	if (srcEpoch !== targetState.epoch - 1) return pos;
	const remap = targetState.base.prevBaseRemap;
	if (remap === undefined) return 0;
	const { authors, spans } = remap;
	let lastEnd = 0;
	for (let i = 0; i < spans.length; i += 1) {
		const [authorIdx, oldStart, newStart, len] = spans[i]!;
		if (newStart >= pos) break;
		const author = authors[authorIdx]!;
		if (author !== "") {
			const effLen = Math.min(newStart + len, pos) - newStart;
			const uncoveredEnd = findUncoveredSpanEdge(author, oldStart, newStart, effLen, observedDeletes, "last");
			if (uncoveredEnd > lastEnd) lastEnd = uncoveredEnd;
		}
	}
	return lastEnd;
}

/**
 * Find the start index `k ∈ [pos, baseLen]` of the leftmost compacted non-base (`author !== ""`) span at or after `pos`
 * that was NOT already observed & deleted by the offline author (`observedDeletes`).
 * Returns `baseLen` when all trailing characters were source-epoch base or already-observed deletions.
 */
function findFirstCompactedNonBaseStartAfter(
	targetState: RichTextState,
	srcEpoch: number,
	pos: number,
	observedDeletes?: readonly RichTextDeleteTarget[]
): number {
	const baseLen = targetState.base.text.length;
	if (pos >= baseLen) return baseLen;
	if (srcEpoch !== targetState.epoch - 1) return pos;
	const remap = targetState.base.prevBaseRemap;
	if (remap === undefined) return baseLen;
	const { authors, spans } = remap;
	for (let i = 0; i < spans.length; i += 1) {
		const [authorIdx, oldStart, newStart, len] = spans[i]!;
		if (newStart + len <= pos) continue;
		const author = authors[authorIdx]!;
		if (author !== "") {
			const trim = Math.max(0, pos - newStart);
			const effLen = len - trim;
			const uncoveredStart = findUncoveredSpanEdge(author, oldStart + trim, newStart + trim, effLen, observedDeletes, "first");
			if (uncoveredStart >= 0) return uncoveredStart;
		}
	}
	return baseLen;
}

/** Rebase a Peritext mark boundary anchor, tracking survival AND exact mapped base position for non-empty span checks. */
function rebaseMarkBoundaryAnchor(
	targetState: RichTextState,
	rawAnchor: PeritextAnchor,
	srcEpoch: number,
	fallbackPos: number,
	expand: PeritextExpandPolicy,
	isStart: boolean,
	covered: CoveredTargetSurvival,
	isRemove: boolean,
	opAuthor: string,
	observedBoundaryDeletes?: readonly RichTextDeleteTarget[]
): Readonly<{ resolved: boolean; mappedPos: number | null; anchor: PeritextAnchor }> {
	const baseText = targetState.base.text;
	const baseLen = baseText.length;
	if (rawAnchor.side === "start" || rawAnchor.side === "end") {
		// Document-boundary anchors require positive evidence of surviving target characters (either via `coveredTargets`
		// or non-retired previous-epoch remap / live author runs) so retired/wiped marks never format unrelated text!
		if (covered.provided) {
			if (!covered.hasSurvivor) {
				return {
					resolved: false,
					mappedPos: null,
					anchor: isStart
						? safeBaseStartAnchor(fallbackPos, baseLen, expand)
						: safeBaseEndAnchor(fallbackPos, baseLen, expand),
				};
			}
			if (isRemove && rawAnchor.side === "start") {
				const baseCandidate = covered.minBase;
				const activeCandidate = covered.firstActive;
				const useActive =
					activeCandidate !== null &&
					(baseCandidate === null ||
						compareItemOrderInState(targetState, activeCandidate, Object.freeze(["", baseCandidate] as const)) < 0);
				const boundaryPos =
					useActive && activeCandidate !== null
						? getActiveBaseGap(targetState, activeCandidate, fallbackPos)
						: baseCandidate;
				if (boundaryPos !== null && boundaryPos > 0) {
					// Narrow ONLY past compacted non-base (`author !== ""`) text inserted concurrently online before `boundaryPos`,
					// skipping source-epoch base and already-observed deleted boundary items so offline insertions at 0 stay suppressed!
					const nonBaseEnd = findLastCompactedNonBaseEndBefore(targetState, srcEpoch, boundaryPos, observedBoundaryDeletes);
					if (nonBaseEnd > 0) {
						const pos = alignOffsetToCodePointBoundary(baseText, nonBaseEnd);
						return { resolved: true, mappedPos: pos, anchor: safeBaseStartAnchor(pos, baseLen, "before") };
					}
				}
			}
			if (isRemove && rawAnchor.side === "end") {
				const baseCandidate = covered.maxBaseEnd;
				const activeCandidate = covered.lastActive;
				const useActive =
					activeCandidate !== null &&
					(baseCandidate === null ||
						compareItemOrderInState(targetState, activeCandidate, Object.freeze(["", baseCandidate - 1] as const)) > 0);
				const boundaryPos =
					useActive && activeCandidate !== null
						? getActiveBaseGap(targetState, activeCandidate, fallbackPos)
						: baseCandidate;
				if (boundaryPos !== null && boundaryPos < baseLen) {
					// Narrow ONLY before compacted non-base (`author !== ""`) text inserted concurrently online at/after `boundaryPos`,
					// skipping source-epoch base and already-observed deleted boundary items so offline insertions at end stay suppressed!
					const nonBaseStart = findFirstCompactedNonBaseStartAfter(targetState, srcEpoch, boundaryPos, observedBoundaryDeletes);
					if (nonBaseStart < baseLen) {
						const pos = alignRangeEndToCodePointBoundary(baseText, 0, nonBaseStart);
						return { resolved: true, mappedPos: pos, anchor: safeBaseEndAnchor(pos, baseLen, "after") };
					}
				}
			}
		} else {
			// When `prevBaseRemap === undefined` at `srcEpoch === targetState.epoch - 1`, the epoch cut was an
			// identity compaction (`base.text` survived 1:1), so `baseLen > 0` proves surviving target text!
			const hasPrevRemapEvidence =
				srcEpoch === targetState.epoch - 1 &&
				(targetState.base.prevBaseRemap === undefined ? baseLen > 0 : targetState.base.prevBaseRemap.spans.length > 0);
			const hasAuthorActiveEvidence = hasAnyLiveAuthorRun(targetState, namespaceDisplacedAuthor(opAuthor, srcEpoch));
			if (!hasPrevRemapEvidence && !hasAuthorActiveEvidence) {
				return {
					resolved: false,
					mappedPos: null,
					anchor: isStart
						? safeBaseStartAnchor(fallbackPos, baseLen, expand)
						: safeBaseEndAnchor(fallbackPos, baseLen, expand),
				};
			}
		}
		if (rawAnchor.side === "start") {
			return { resolved: true, mappedPos: 0, anchor: Object.freeze({ side: "start" as const, itemId: null }) };
		}
		return {
			resolved: true,
			mappedPos: baseLen,
			anchor: Object.freeze({ side: "end" as const, itemId: null }),
		};
	}
	if (rawAnchor.itemId !== null) {
		if (rawAnchor.itemId[0] !== "") {
			const nsItem = namespaceDisplacedItemId(rawAnchor.itemId, srcEpoch);
			if (hasLiveActiveItem(targetState, nsItem)) {
				return { resolved: true, mappedPos: null, anchor: Object.freeze({ side: rawAnchor.side, itemId: nsItem }) };
			}
		}
		const translated = translatePrevItemPoint(
			targetState,
			rawAnchor.itemId[0],
			rawAnchor.itemId[1],
			srcEpoch,
			isStart ? "right" : "left"
		);
		if (translated !== null && (translated.exact || !covered.hasSurvivor)) {
			const rawPoint = translated.exact && rawAnchor.side === "after" ? translated.newIdx + 1 : translated.newIdx;
			if (isStart) {
				const pos = alignOffsetToCodePointBoundary(baseText, rawPoint);
				return { resolved: translated.exact, mappedPos: pos, anchor: safeBaseStartAnchor(pos, baseLen, expand) };
			}
			const pos = alignRangeEndToCodePointBoundary(baseText, 0, rawPoint);
			return { resolved: translated.exact, mappedPos: pos, anchor: safeBaseEndAnchor(pos, baseLen, expand) };
		}
		// When an endpoint item (base or non-base) was deleted before compaction, recover the exact surviving interior
		// from `coveredTargets` (spanning both compacted `prevBaseRemap` items AND live rebased active items)!
		if (covered.hasSurvivor) {
			if (isStart) {
				const baseCandidate = covered.minBase;
				const activeCandidate = covered.firstActive;
				const useActive =
					activeCandidate !== null &&
					(baseCandidate === null ||
						compareItemOrderInState(targetState, activeCandidate, Object.freeze(["", baseCandidate] as const)) < 0);
				if (useActive && activeCandidate !== null) {
					if (expand === "before" || expand === "both") {
						// Preserve `expand: "before" | "both"` deterministically using the immutable left base boundary of `activeCandidate`'s gap!
						const gapK = getActiveBaseGap(targetState, activeCandidate, fallbackPos);
						return {
							resolved: true,
							mappedPos: null,
							anchor:
								gapK > 0
									? Object.freeze({ side: "after" as const, itemId: Object.freeze(["", gapK - 1] as const) })
									: Object.freeze({ side: "start" as const, itemId: null }),
						};
					}
					return {
						resolved: true,
						mappedPos: null,
						anchor: Object.freeze({ side: "before" as const, itemId: activeCandidate }),
					};
				}
				if (baseCandidate !== null) {
					const pos = alignOffsetToCodePointBoundary(baseText, baseCandidate);
					return { resolved: true, mappedPos: pos, anchor: safeBaseStartAnchor(pos, baseLen, expand) };
				}
			} else {
				const baseCandidate = covered.maxBaseEnd;
				const activeCandidate = covered.lastActive;
				const useActive =
					activeCandidate !== null &&
					(baseCandidate === null ||
						compareItemOrderInState(targetState, activeCandidate, Object.freeze(["", baseCandidate - 1] as const)) > 0);
				if (useActive && activeCandidate !== null) {
					if (expand === "after" || expand === "both") {
						// Preserve `expand: "after" | "both"` deterministically using the immutable right base boundary of `activeCandidate`'s gap!
						const gapK = getActiveBaseGap(targetState, activeCandidate, fallbackPos);
						return {
							resolved: true,
							mappedPos: null,
							anchor:
								gapK < baseLen
									? Object.freeze({ side: "before" as const, itemId: Object.freeze(["", gapK] as const) })
									: Object.freeze({ side: "end" as const, itemId: null }),
						};
					}
					return {
						resolved: true,
						mappedPos: null,
						anchor: Object.freeze({ side: "after" as const, itemId: activeCandidate }),
					};
				}
				if (baseCandidate !== null) {
					const pos = alignRangeEndToCodePointBoundary(baseText, 0, baseCandidate);
					return { resolved: true, mappedPos: pos, anchor: safeBaseEndAnchor(pos, baseLen, expand) };
				}
			}
		}
	}
	return {
		resolved: false,
		mappedPos: null,
		anchor: isStart
			? safeBaseStartAnchor(fallbackPos, baseLen, expand)
			: safeBaseEndAnchor(fallbackPos, baseLen, expand),
	};
}

/** Check whether a non-base YATA character ID is already live in `targetState.runs` (e.g. from an earlier rebased offline op). */
function hasLiveActiveItem(state: RichTextState, id: RichTextItemId | null): boolean {
	if (id === null || id[0] === "") return false;
	return findRunContainingIndexed(getRuntimeIndex(state), id) >= 0;
}

/** Check whether any character in a non-base delete target `[author, startSeq, len]` is live in `targetState.runs` (O(log K)). */
function hasLiveActiveTarget(state: RichTextState, target: RichTextDeleteTarget): boolean {
	const [author, startSeq, len] = target;
	if (author === "" || len <= 0) return false;
	const index = getRuntimeIndex(state);
	const list = index.byAuthor.get(author);
	if (list === undefined || list.length === 0) return false;
	const endSeq = startSeq + len;
	const runs = index.effectiveRuns;
	// Binary search on `list` (sorted by ascending `run.id[1]`) for the first run with `run.id[1] + run.len > startSeq`.
	let lo = 0;
	let hi = list.length;
	while (lo < hi) {
		const mid = (lo + hi) >>> 1;
		const run = runs[list[mid]!]!;
		if (run.id[1] + run.len <= startSeq) {
			lo = mid + 1;
		} else {
			hi = mid;
		}
	}
	if (lo >= list.length) return false;
	const candidate = runs[list[lo]!]!;
	return candidate.id[1] < endSeq && candidate.id[1] + candidate.len > startSeq;
}

/**
 * Rebase delete target list preserving live rebased active targets AND exact surviving `prevBaseRemap` targets.
 * Ambiguous stale targets from `>= 2` epochs ago whose remap history has been retired are safely ignored
 * rather than guessing offsets and deleting unrelated surviving characters.
 */
function rebaseDeleteTargets(
	targetState: RichTextState,
	rawTargets: readonly RichTextDeleteTarget[],
	sourceEpoch: number,
	_fallbackStart: number,
	_fallbackEnd: number
): readonly RichTextDeleteTarget[] {
	const preserved: RichTextDeleteTarget[] = [];
	for (let i = 0; i < rawTargets.length; i += 1) {
		const [author, startSeq, len] = rawTargets[i]!;
		const compactedMatches = translatePrevItemRange(targetState, author, startSeq, len, sourceEpoch);
		for (let t = 0; t < compactedMatches.length; t += 1) {
			preserved.push(compactedMatches[t]!);
		}
		if (author !== "") {
			const nsTarget: RichTextDeleteTarget = Object.freeze([
				namespaceDisplacedAuthor(author, sourceEpoch),
				startSeq,
				len,
			] as const);
			if (hasLiveActiveTarget(targetState, nsTarget)) {
				preserved.push(nsTarget);
			}
		}
	}
	return Object.freeze(preserved);
}

/** Construct a valid compacted-base start anchor safely even when `baseLen === 0` or `start >= baseLen`. */
function safeBaseStartAnchor(start: number, baseLen: number, expand: PeritextExpandPolicy): PeritextAnchor {
	if (baseLen === 0) return Object.freeze({ side: "start" as const, itemId: null });
	const clamped = Math.max(0, Math.min(start, baseLen));
	if (expand === "before" || expand === "both") {
		return clamped === 0
			? Object.freeze({ side: "start" as const, itemId: null })
			: Object.freeze({ side: "after" as const, itemId: Object.freeze(["", clamped - 1] as const) });
	}
	return clamped >= baseLen
		? Object.freeze({ side: "end" as const, itemId: null })
		: Object.freeze({ side: "before" as const, itemId: Object.freeze(["", clamped] as const) });
}

/** Construct a valid compacted-base end anchor safely even when `baseLen === 0` or `end <= 0`. */
function safeBaseEndAnchor(end: number, baseLen: number, expand: PeritextExpandPolicy): PeritextAnchor {
	if (baseLen === 0) return Object.freeze({ side: "end" as const, itemId: null });
	const clamped = Math.max(0, Math.min(end, baseLen));
	if (expand === "after" || expand === "both") {
		return clamped >= baseLen
			? Object.freeze({ side: "end" as const, itemId: null })
			: Object.freeze({ side: "before" as const, itemId: Object.freeze(["", clamped] as const) });
	}
	return clamped <= 0
		? Object.freeze({ side: "start" as const, itemId: null })
		: Object.freeze({ side: "after" as const, itemId: Object.freeze(["", clamped - 1] as const) });
}

/**
 * Deterministic Displaced-Edit Rebase (`rebaseDisplacedRichTextOp`):
 * Maps an edit authored against an earlier epoch `op.sourceEpoch < targetState.epoch` cleanly onto
 * `targetState.base`, namespacing displaced item IDs by `sourceEpoch` (preventing cross-epoch ID reuse)
 * and preserving mixed active + compacted-base dependencies!
 */
export function rebaseDisplacedRichTextOp(
	targetState: RichTextState,
	op: RichTextEditOperation
): RichTextEditOperation | null {
	if (op.sourceEpoch >= targetState.epoch) {
		return op;
	}
	const srcEpoch = op.sourceEpoch;
	const nsOpId = namespaceDisplacedOpId(op.opId, srcEpoch);
	const baseText = targetState.base.text;
	const baseLen = baseText.length;
	const clampPoint = (pos: number): number => alignOffsetToCodePointBoundary(baseText, pos);
	const clampEnd = (rawStart: number, alignedStart: number, rawEnd: number): number =>
		rawEnd <= rawStart ? alignedStart : alignRangeEndToCodePointBoundary(baseText, alignedStart, rawEnd);

	switch (op.action) {
		case "insert": {
			const pos = clampPoint(op.fallbackOffset);
			const { originLeft, originRight } = rebaseInsertOriginPair(
				targetState,
				op.originLeft,
				op.originRight,
				srcEpoch,
				pos
			);
			return Object.freeze({
				action: "insert" as const,
				opId: nsOpId,
				itemId: namespaceDisplacedItemId(op.itemId, srcEpoch)!,
				originLeft,
				originRight,
				text: op.text,
				sourceEpoch: targetState.epoch,
				fallbackOffset: pos,
			});
		}
		case "delete": {
			const targets = rebaseDeleteTargets(targetState, op.targets, srcEpoch, op.fallbackStart, op.fallbackEnd);
			if (targets.length === 0) return null;
			const start = clampPoint(op.fallbackStart);
			const end = clampEnd(op.fallbackStart, start, op.fallbackEnd);
			return Object.freeze({
				action: "delete" as const,
				opId: nsOpId,
				targets,
				sourceEpoch: targetState.epoch,
				fallbackStart: start,
				fallbackEnd: end,
			});
		}
		case "addMark": {
			const start = clampPoint(op.fallbackStart);
			const end = clampEnd(op.fallbackStart, start, op.fallbackEnd);
			const expand = op.expand ?? PERITEXT_DEFAULT_EXPAND[op.markType];
			const covered = inspectCoveredTargets(targetState, op.coveredTargets, srcEpoch);
			if (covered.provided && !covered.hasSurvivor) return null;
			const resStart = rebaseMarkBoundaryAnchor(targetState, op.start, srcEpoch, start, expand, true, covered, false, op.opId[1]);
			const resEnd = rebaseMarkBoundaryAnchor(targetState, op.end, srcEpoch, end, expand, false, covered, false, op.opId[1]);
			const hasSurvivingInterior =
				resStart.mappedPos !== null && resEnd.mappedPos !== null && resStart.mappedPos < resEnd.mappedPos;
			// Drop marks if either endpoint is completely unmapped (deleted active item or retired epoch — never guess with stale fallback offsets!)
			// or if neither endpoint survived and no surviving base characters sit strictly between the mapped gap coordinates.
			const startUnmapped = !resStart.resolved && resStart.mappedPos === null;
			const endUnmapped = !resEnd.resolved && resEnd.mappedPos === null;
			// Admission depends ONLY on immutable compacted remap coordinates & monotone active-run presence (never active visible offsets).
			const collapsedMappedRange =
				covered.firstActive === null &&
				op.start.side !== "start" &&
				op.end.side !== "end" &&
				resStart.mappedPos !== null &&
				resEnd.mappedPos !== null &&
				resStart.mappedPos >= resEnd.mappedPos;
			if (
				startUnmapped ||
				endUnmapped ||
				collapsedMappedRange ||
				(!resStart.resolved && !resEnd.resolved && !hasSurvivingInterior)
			) {
				return null;
			}
			const startAnchor = resStart.anchor;
			const endAnchor = resEnd.anchor;
			if (
				startAnchor.side === endAnchor.side &&
				itemIdsEqual(startAnchor.itemId, endAnchor.itemId) &&
				start >= end
			) {
				return null;
			}
			const rebasedCovered =
				op.coveredTargets !== undefined
					? rebaseDeleteTargets(targetState, op.coveredTargets, srcEpoch, start, end)
					: undefined;
			return Object.freeze({
				action: "addMark" as const,
				opId: nsOpId,
				markType: op.markType,
				start: startAnchor,
				end: endAnchor,
				...(op.attrs !== undefined ? { attrs: op.attrs } : {}),
				expand,
				sourceEpoch: targetState.epoch,
				fallbackStart: start,
				fallbackEnd: end,
				...(rebasedCovered !== undefined && rebasedCovered.length > 0 ? { coveredTargets: rebasedCovered } : {}),
			});
		}
		case "removeMark": {
			const start = clampPoint(op.fallbackStart);
			const end = clampEnd(op.fallbackStart, start, op.fallbackEnd);
			const covered = inspectCoveredTargets(targetState, op.coveredTargets, srcEpoch);
			if (covered.provided && !covered.hasSurvivor) return null;
			const resStart = rebaseMarkBoundaryAnchor(
				targetState,
				op.start,
				srcEpoch,
				start,
				"none",
				true,
				covered,
				true,
				op.opId[1],
				op.observedBoundaryDeletes
			);
			const resEnd = rebaseMarkBoundaryAnchor(
				targetState,
				op.end,
				srcEpoch,
				end,
				"none",
				false,
				covered,
				true,
				op.opId[1],
				op.observedBoundaryDeletes
			);
			const hasSurvivingInterior =
				resStart.mappedPos !== null && resEnd.mappedPos !== null && resStart.mappedPos < resEnd.mappedPos;
			// Drop marks if either endpoint is completely unmapped (deleted active item or retired epoch — never guess with stale fallback offsets!)
			// or if neither endpoint survived and no surviving base characters sit strictly between the mapped gap coordinates.
			const startUnmapped = !resStart.resolved && resStart.mappedPos === null;
			const endUnmapped = !resEnd.resolved && resEnd.mappedPos === null;
			// Admission depends ONLY on immutable compacted remap coordinates & monotone active-run presence (never active visible offsets).
			const collapsedMappedRange =
				covered.firstActive === null &&
				op.start.side !== "start" &&
				op.end.side !== "end" &&
				resStart.mappedPos !== null &&
				resEnd.mappedPos !== null &&
				resStart.mappedPos >= resEnd.mappedPos;
			if (
				startUnmapped ||
				endUnmapped ||
				collapsedMappedRange ||
				(!resStart.resolved && !resEnd.resolved && !hasSurvivingInterior)
			) {
				return null;
			}
			const startAnchor = resStart.anchor;
			const endAnchor = resEnd.anchor;
			if (
				startAnchor.side === endAnchor.side &&
				itemIdsEqual(startAnchor.itemId, endAnchor.itemId) &&
				start >= end
			) {
				return null;
			}
			const rebasedCovered =
				op.coveredTargets !== undefined
					? rebaseDeleteTargets(targetState, op.coveredTargets, srcEpoch, start, end)
					: undefined;
			return Object.freeze({
				action: "removeMark" as const,
				opId: nsOpId,
				markType: op.markType,
				start: startAnchor,
				end: endAnchor,
				...(op.attrs !== undefined ? { attrs: op.attrs } : {}),
				sourceEpoch: targetState.epoch,
				fallbackStart: start,
				fallbackEnd: end,
				...(rebasedCovered !== undefined && rebasedCovered.length > 0 ? { coveredTargets: rebasedCovered } : {}),
			});
		}
		case "replaceRange": {
			const start = clampPoint(op.fallbackStart);
			const end = clampEnd(op.fallbackStart, start, op.fallbackEnd);
			const deleteTargets = rebaseDeleteTargets(
				targetState,
				op.deleteTargets,
				srcEpoch,
				op.fallbackStart,
				op.fallbackEnd
			);
			const insertSpec =
				op.insert !== undefined
					? (() => {
							const { originLeft, originRight } = rebaseInsertOriginPair(
								targetState,
								op.insert.originLeft,
								op.insert.originRight,
								srcEpoch,
								start
							);
							return Object.freeze({
								itemId: namespaceDisplacedItemId(op.insert.itemId, srcEpoch)!,
								originLeft,
								originRight,
								text: op.insert.text,
							});
						})()
					: undefined;
			if (deleteTargets.length === 0 && insertSpec === undefined) return null;
			return Object.freeze({
				action: "replaceRange" as const,
				opId: nsOpId,
				deleteTargets,
				...(insertSpec !== undefined ? { insert: insertSpec } : {}),
				sourceEpoch: targetState.epoch,
				fallbackStart: start,
				fallbackEnd: end,
			});
		}
	}
}

/** Apply one `RichTextOperation` deterministically to a `RichTextState`. */
export function applyRichTextOperation(state: RichTextState, rawOp: RichTextOperation): RichTextState {
	if (rawOp.action === "compactEpoch") {
		return compactRichTextEpoch(state);
	}
	// Automatically rebase displaced ops from earlier epochs deterministically onto the current epoch base.
	if (rawOp.sourceEpoch > state.epoch) {
		throw new TypeError(
			`rich-text operation sourceEpoch ${rawOp.sourceEpoch} exceeds state epoch ${state.epoch}`
		);
	}
	const op = rawOp.sourceEpoch < state.epoch ? rebaseDisplacedRichTextOp(state, rawOp) : rawOp;
	if (op === null) return state;

	const nextLamport = Math.max(state.maxLamport, op.opId[0]);

	switch (op.action) {
		case "insert": {
			assertValidUnicodeString(op.text, "insert text", RICHTEXT_LIMITS.maxInsertLength);
			if (op.text.length === 0) return state;
			const itemId = freezeItemId(op.itemId)!;
			if (itemId[0].length === 0) throw new TypeError("insert author cannot be empty");
			const originLeft = freezeItemId(op.originLeft);
			const originRight = freezeItemId(op.originRight);
			const runs = materializeRuns(state);
			const changed = integrateInsertIntoRuns(runs, itemId, originLeft, originRight, op.text);
			if (!changed) {
				return nextLamport === state.maxLamport
					? state
					: Object.freeze({ ...state, maxLamport: nextLamport });
			}
			if (runs.length > RICHTEXT_LIMITS.maxRuns) throw new TypeError("rich text maxRuns exceeded");
			// Enforce delivery-order-independent monotone run-char capacity (`totalRunChars` only grows on inserts!).
			let totalRunChars = 0;
			for (let r = 0; r < runs.length; r += 1) totalRunChars += runs[r]!.len;
			if (totalRunChars > RICHTEXT_LIMITS.maxTotalRunChars) {
				throw new TypeError("rich text maxTotalRunChars exceeded (compact epoch required)");
			}
			return Object.freeze({
				version: 1 as const,
				epoch: state.epoch,
				base: state.base,
				runs: Object.freeze(runs),
				markOps: state.markOps,
				maxLamport: nextLamport,
			});
		}
		case "delete": {
			if (op.targets.length === 0) return state;
			const runs = materializeRuns(state);
			const changed = integrateDeleteIntoRuns(runs, op.targets);
			if (!changed) {
				return nextLamport === state.maxLamport
					? state
					: Object.freeze({ ...state, maxLamport: nextLamport });
			}
			if (runs.length > RICHTEXT_LIMITS.maxRuns) throw new TypeError("rich text maxRuns exceeded");
			return Object.freeze({
				version: 1 as const,
				epoch: state.epoch,
				base: state.base,
				runs: Object.freeze(runs),
				markOps: state.markOps,
				maxLamport: nextLamport,
			});
		}
		case "addMark":
		case "removeMark": {
			if (!MARK_TYPE_SET.has(op.markType)) throw new TypeError(`unsupported markType: ${String(op.markType)}`);
			const attrs = normalizeAttrs(op.markType, op.attrs, op.action === "addMark");
			const markOp: PeritextMarkOp = Object.freeze({
				opId: freezeOpId(op.opId),
				kind: op.action,
				markType: op.markType,
				start: freezeAnchor(op.start),
				end: freezeAnchor(op.end),
				...(attrs !== undefined ? { attrs } : {}),
			});
			const nextMarkOps = insertMarkOpSorted(state.markOps, markOp);
			if (nextMarkOps.length > RICHTEXT_LIMITS.maxMarkOps) {
				throw new TypeError("rich text maxMarkOps exceeded");
			}
			const nextState = Object.freeze({
				version: 1 as const,
				epoch: state.epoch,
				base: state.base,
				runs: state.runs,
				markOps: nextMarkOps,
				maxLamport: nextLamport,
			});
			// Enforce symmetric, monotone attribute budget so admission is 100% delivery-order-independent AND compaction never overflows!
			if (nextMarkOps !== state.markOps && (op.markType === "link" || op.markType === "comment")) {
				if (getMonotoneMarkAttrBound(nextState) > RICHTEXT_LIMITS.maxTotalMarkAttrChars) {
					throw new TypeError("rich text maxTotalMarkAttrChars exceeded");
				}
			}
			return nextState;
		}
		case "replaceRange": {
			const runs = materializeRuns(state);
			let changed = false;
			if (op.deleteTargets.length > 0) {
				changed = integrateDeleteIntoRuns(runs, op.deleteTargets) || changed;
			}
			if (op.insert !== undefined && op.insert.text.length > 0) {
				assertValidUnicodeString(op.insert.text, "replaceRange insert text", RICHTEXT_LIMITS.maxInsertLength);
				const itemId = freezeItemId(op.insert.itemId)!;
				if (itemId[0].length === 0) throw new TypeError("insert author cannot be empty");
				const originLeft = freezeItemId(op.insert.originLeft);
				const originRight = freezeItemId(op.insert.originRight);
				changed = integrateInsertIntoRuns(runs, itemId, originLeft, originRight, op.insert.text) || changed;
			}
			if (!changed) {
				return nextLamport === state.maxLamport
					? state
					: Object.freeze({ ...state, maxLamport: nextLamport });
			}
			if (runs.length > RICHTEXT_LIMITS.maxRuns) throw new TypeError("rich text maxRuns exceeded");
			let totalRunChars = 0;
			for (let r = 0; r < runs.length; r += 1) totalRunChars += runs[r]!.len;
			if (totalRunChars > RICHTEXT_LIMITS.maxTotalRunChars) {
				throw new TypeError("rich text maxTotalRunChars exceeded (compact epoch required)");
			}
			return Object.freeze({
				version: 1 as const,
				epoch: state.epoch,
				base: state.base,
				runs: Object.freeze(runs),
				markOps: state.markOps,
				maxLamport: nextLamport,
			});
		}
	}
}

// ============================================================================
// LOCAL OPERATION BUILDERS (visible offsets -> YATA/Peritext ops)
// ============================================================================

export function buildInsertOp(
	state: RichTextState,
	author: string,
	seq: number,
	offset: number,
	text: string
): RichTextInsertOperation {
	assertValidAuthor(author, false, false);
	assertValidUnicodeString(text, "insert text", RICHTEXT_LIMITS.maxInsertLength);
	const clamped = alignVisibleOffset(state, offset);
	const { originLeft, originRight } = getInsertOriginsAtOffset(state, clamped);
	const lamport = state.maxLamport + 1;
	return Object.freeze({
		action: "insert" as const,
		opId: Object.freeze([lamport, author, seq] as const),
		itemId: Object.freeze([author, seq] as const),
		originLeft,
		originRight,
		text,
		sourceEpoch: state.epoch,
		fallbackOffset: clamped,
	});
}

export function buildDeleteOp(
	state: RichTextState,
	author: string,
	seq: number,
	start: number,
	end: number
): RichTextDeleteOperation {
	assertValidAuthor(author, false, false);
	const from = alignVisibleOffset(state, start);
	const to = end <= start ? from : alignVisibleRangeEnd(state, from, end);
	const targets = getDeleteTargetsForRange(state, from, to);
	const lamport = state.maxLamport + 1;
	return Object.freeze({
		action: "delete" as const,
		opId: Object.freeze([lamport, author, seq] as const),
		targets,
		sourceEpoch: state.epoch,
		fallbackStart: from,
		fallbackEnd: to,
	});
}

export function buildAddMarkOp(
	state: RichTextState,
	author: string,
	seq: number,
	start: number,
	end: number,
	markType: RichTextMarkType,
	attrs?: RichTextMarkAttrs,
	expand?: PeritextExpandPolicy
): RichTextAddMarkOperation {
	assertValidAuthor(author, false, false);
	const from = alignVisibleOffset(state, start);
	const to = end <= start ? from : alignVisibleRangeEnd(state, from, end);
	const effectiveExpand = expand ?? PERITEXT_DEFAULT_EXPAND[markType];
	const anchors = getPeritextAnchorsForRange(state, from, to, effectiveExpand);
	const coveredTargets = from < to ? getDeleteTargetsForRange(state, from, to) : undefined;
	const normalizedAttrs = normalizeAttrs(markType, attrs, true);
	const lamport = state.maxLamport + 1;
	return Object.freeze({
		action: "addMark" as const,
		opId: Object.freeze([lamport, author, seq] as const),
		markType,
		start: anchors.start,
		end: anchors.end,
		...(normalizedAttrs !== undefined ? { attrs: normalizedAttrs } : {}),
		expand: effectiveExpand,
		sourceEpoch: state.epoch,
		fallbackStart: from,
		fallbackEnd: to,
		...(coveredTargets !== undefined && coveredTargets.length > 0 ? { coveredTargets } : {}),
	});
}

export function buildRemoveMarkOp(
	state: RichTextState,
	author: string,
	seq: number,
	start: number,
	end: number,
	markType: RichTextMarkType,
	attrs?: RichTextMarkAttrs
): RichTextRemoveMarkOperation {
	assertValidAuthor(author, false, false);
	const visLen = getRichTextVisibleLength(state);
	const from = alignVisibleOffset(state, start);
	const to = end <= start ? from : alignVisibleRangeEnd(state, from, end);
	const anchors = getPeritextAnchorsForRange(state, from, to, "none");
	// When removing a mark all the way to the document start or end, anchor on the document boundary
	// so older `expand: "before" | "after" | "both"` marks do not leak formatting past the removed boundary.
	const startAnchor: PeritextAnchor =
		from < to && from === 0 ? Object.freeze({ side: "start" as const, itemId: null }) : anchors.start;
	const endAnchor: PeritextAnchor =
		from < to && to === visLen ? Object.freeze({ side: "end" as const, itemId: null }) : anchors.end;
	const normalizedAttrs = attrs !== undefined ? normalizeAttrs(markType, attrs) : undefined;
	const coveredTargets = from < to ? getDeleteTargetsForRange(state, from, to) : undefined;
	const observedBoundaryDeletes = collectBoundaryDeletedNonBaseRuns(
		state,
		startAnchor.side === "start",
		endAnchor.side === "end"
	);
	const lamport = state.maxLamport + 1;
	return Object.freeze({
		action: "removeMark" as const,
		opId: Object.freeze([lamport, author, seq] as const),
		markType,
		start: startAnchor,
		end: endAnchor,
		...(normalizedAttrs !== undefined ? { attrs: normalizedAttrs } : {}),
		sourceEpoch: state.epoch,
		fallbackStart: from,
		fallbackEnd: to,
		...(coveredTargets !== undefined && coveredTargets.length > 0 ? { coveredTargets } : {}),
		...(observedBoundaryDeletes !== undefined ? { observedBoundaryDeletes } : {}),
	});
}

export function buildReplaceRangeOp(
	state: RichTextState,
	author: string,
	seq: number,
	start: number,
	end: number,
	insertText: string
): RichTextReplaceRangeOperation {
	assertValidAuthor(author, false, false);
	assertValidUnicodeString(insertText, "replaceRange insert text", RICHTEXT_LIMITS.maxInsertLength);
	const from = alignVisibleOffset(state, start);
	const to = end <= start ? from : alignVisibleRangeEnd(state, from, end);
	const deleteTargets = getDeleteTargetsForRange(state, from, to);
	const lamport = state.maxLamport + 1;
	let insertSpec:
		| Readonly<{
				itemId: RichTextItemId;
				originLeft: RichTextItemId | null;
				originRight: RichTextItemId | null;
				text: string;
		  }>
		| undefined;
	if (insertText.length > 0) {
		const { originLeft, originRight } = getInsertOriginsAtOffset(state, from);
		insertSpec = Object.freeze({
			itemId: Object.freeze([author, seq] as const),
			originLeft,
			originRight,
			text: insertText,
		});
	}
	return Object.freeze({
		action: "replaceRange" as const,
		opId: Object.freeze([lamport, author, seq] as const),
		deleteTargets,
		...(insertSpec !== undefined ? { insert: insertSpec } : {}),
		sourceEpoch: state.epoch,
		fallbackStart: from,
		fallbackEnd: to,
	});
}
