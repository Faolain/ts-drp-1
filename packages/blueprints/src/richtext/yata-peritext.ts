import { isProvedRichTextOp, markProvedRichTextOp } from "./internal-proved-ops.js";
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
	type RichTextDeleteOperation,
	type RichTextDeleteTarget,
	type RichTextEditOperation,
	type RichTextInsertOperation,
	type RichTextItemId,
	type RichTextMarkAttrs,
	type RichTextMarkType,
	type RichTextOperation,
	type RichTextOpId,
	type RichTextPrevRemap,
	type RichTextRemoveMarkOperation,
	type RichTextReplaceRangeOperation,
	type RichTextState,
	type YataRun,
} from "./types.js";

const MARK_TYPE_SET: ReadonlySet<string> = new Set(RICHTEXT_MARK_TYPES);
const EXPAND_POLICY_SET: ReadonlySet<string> = new Set(["after", "before", "both", "none"]);

function assertSafeIntegerOffset(value: number, label: string): number {
	if (typeof value !== "number" || !Number.isSafeInteger(value)) {
		throw new TypeError(`invalid rich-text ${label}`);
	}
	return Object.is(value, -0) ? 0 : value;
}

/** Validate `state.maxLamport` and return `state.maxLamport + 1` strictly within safe integer bounds. */
export function nextSafeRichTextLamport(state: RichTextState): number {
	const cur = state.maxLamport;
	if (typeof cur !== "number" || !Number.isSafeInteger(cur) || cur < 0 || cur >= Number.MAX_SAFE_INTEGER) {
		throw new TypeError("invalid opId");
	}
	return cur + 1;
}

/** Derived in-memory runtime index + YATA cursor cache held weakly beside a frozen `RichTextState`. Never authority. */
interface RichTextRuntimeIndex {
	visibleLength: number;
	tombstoneCount: number;
	totalRunChars: number;
	effectiveRuns: readonly YataRun[];
	/** Prefix visible offsets (`prefixVisible[i]` = visible chars strictly before `effectiveRuns[i]`).
	 * Valid for all `0 <= i < prefixDirtyFrom` (fully valid when `prefixDirtyFrom > effectiveRuns.length`). */
	prefixVisible: Int32Array;
	prefixDirtyFrom: number;
	/** Per-author sorted list of run indices (ascending `effectiveRuns[idx].id[1]`) for O(log K) item lookup. */
	byAuthor: Map<string, number[]>;
	/** Authors that have overlapping sequence intervals (only possible in externally crafted states; disables hint ambiguity). */
	overlapAuthors: Set<string>;
	/** Per-author exclusive max seq (`max(run.id[1] + run.len)`) for O(1) idempotency checks. */
	authorMaxSeq: Map<string, number>;
	/** Verified hint: most recently touched run index per author for O(1) cursor insert/delete. */
	lastRunByAuthor: Map<string, number>;
	/** Verified hint: most recently queried visible run cursor for O(1) sequential local ops. */
	lastVisRunIdx: number;
	lastVisRunStart: number;
	lastVisRunEnd: number;
}

/** Strict single-owner WeakMap: every `RichTextRuntimeIndex` belongs to at most ONE `RichTextState` at a time. */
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
	const len = author.length;
	if (!allowEmpty && len === 0) throw new TypeError("rich-text author cannot be empty");
	if (len > RICHTEXT_LIMITS.maxAuthorLength) throw new TypeError("invalid author");
	let totalBytes = 0;
	let sepIdx = -1;
	let baseBytes = 0;
	for (let i = 0; i < len; i += 1) {
		const code = author.charCodeAt(i);
		if (code === 0xfeff) throw new TypeError("author cannot contain U+FEFF");
		if (code === 0x1f && sepIdx < 0) {
			sepIdx = i;
			baseBytes = totalBytes;
		}
		if (code < 0x80) {
			totalBytes += 1;
		} else if (code < 0x800) {
			totalBytes += 2;
		} else if (code >= 0xd800 && code <= 0xdbff) {
			if (i + 1 >= len) throw new TypeError("author contains unpaired high surrogate");
			const low = author.charCodeAt(i + 1);
			if (low < 0xdc00 || low > 0xdfff) throw new TypeError("author contains unpaired high surrogate");
			totalBytes += 4;
			i += 1;
		} else if (code >= 0xdc00 && code <= 0xdfff) {
			throw new TypeError("author contains unpaired low surrogate");
		} else {
			totalBytes += 3;
		}
	}
	if (totalBytes > RICHTEXT_LIMITS.maxAuthorLength) {
		throw new TypeError("rich-text author exceeds max UTF-8 byte length");
	}
	if (sepIdx < 0) {
		if (totalBytes > RICHTEXT_LIMITS.maxFreshAuthorBytes) {
			throw new TypeError("fresh rich-text author exceeds maxFreshAuthorBytes (96 UTF-8 bytes)");
		}
		return author;
	}
	if (!allowNamespaced) {
		throw new TypeError("fresh rich-text author cannot contain displaced namespace separator");
	}
	const tag = author.slice(sepIdx + 1);
	if (
		sepIdx === 0 ||
		baseBytes > RICHTEXT_LIMITS.maxFreshAuthorBytes ||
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

function freezeItemId(id: RichTextItemId): RichTextItemId;
function freezeItemId(id: RichTextItemId | null): RichTextItemId | null;
function freezeItemId(id: RichTextItemId | null): RichTextItemId | null {
	if (id === null) return null;
	if (!Number.isSafeInteger(id[1]) || id[1] < 0) throw new TypeError("invalid item seq");
	assertValidAuthor(id[0], true);
	return Object.freeze([id[0], id[1] === 0 ? 0 : id[1]] as const);
}

function freezeOpId(opId: RichTextOpId): RichTextOpId {
	if (!Number.isSafeInteger(opId[0]) || opId[0] < 0 || !Number.isSafeInteger(opId[2]) || opId[2] < 0) {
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
	// Canonical arrays are dense. Spread avoids the slow slice path for frozen arrays on V8.
	if (state.runs.length > 0) return [...state.runs];
	if (state.base.text.length === 0) return [];
	return [makeBaseRun(state.base.text)];
}

function buildRuntimeIndexFromRuns(effectiveRuns: readonly YataRun[]): RichTextRuntimeIndex {
	const rLen = effectiveRuns.length;
	const prefixVisible = new Int32Array(Math.max(16, (rLen + 1) * 2));
	const byAuthor = new Map<string, number[]>();
	const overlapAuthors = new Set<string>();
	const authorMaxSeq = new Map<string, number>();
	const lastRunByAuthor = new Map<string, number>();
	let visible = 0;
	let tombstones = 0;
	let totalRunChars = 0;
	for (let i = 0; i < rLen; i += 1) {
		prefixVisible[i] = visible;
		const run = effectiveRuns[i];
		totalRunChars += run.len;
		if (run.deleted) {
			tombstones += run.len;
		} else {
			visible += run.len;
		}
		const author = run.id[0];
		const endSeq = run.id[1] + run.len;
		const prevMax = authorMaxSeq.get(author);
		if (prevMax === undefined || endSeq > prevMax) {
			authorMaxSeq.set(author, endSeq);
			lastRunByAuthor.set(author, i);
		}
		let list = byAuthor.get(author);
		if (list === undefined) {
			list = [i];
			byAuthor.set(author, list);
		} else {
			list.push(i);
		}
	}
	prefixVisible[rLen] = visible;
	// Sort each author's run index list by ascending `(run.id[1], runIdx)` and detect any overlapping intervals.
	for (const [author, list] of byAuthor.entries()) {
		if (list.length > 1) {
			let sorted = true;
			for (let i = 1; i < list.length; i += 1) {
				const prevSeq = effectiveRuns[list[i - 1]].id[1];
				const curSeq = effectiveRuns[list[i]].id[1];
				if (prevSeq > curSeq || (prevSeq === curSeq && list[i - 1] > list[i])) {
					sorted = false;
					break;
				}
			}
			if (!sorted) {
				list.sort((a, b) => effectiveRuns[a].id[1] - effectiveRuns[b].id[1] || a - b);
			}
			for (let i = 1; i < list.length; i += 1) {
				const prev = effectiveRuns[list[i - 1]];
				const cur = effectiveRuns[list[i]];
				if (prev.id[1] + prev.len > cur.id[1]) {
					overlapAuthors.add(author);
					break;
				}
			}
		}
	}
	return {
		visibleLength: visible,
		tombstoneCount: tombstones,
		totalRunChars,
		effectiveRuns,
		prefixVisible,
		prefixDirtyFrom: rLen + 1,
		byAuthor,
		overlapAuthors,
		authorMaxSeq,
		lastRunByAuthor,
		lastVisRunIdx: -1,
		lastVisRunStart: 0,
		lastVisRunEnd: 0,
	};
}

function getRuntimeIndex(state: RichTextState): RichTextRuntimeIndex {
	const cached = stateIndexCache.get(state);
	if (cached !== undefined) return cached;
	const effectiveRuns: readonly YataRun[] =
		state.runs.length > 0
			? state.runs
			: state.base.text.length > 0
				? Object.freeze([makeBaseRun(state.base.text)])
				: Object.freeze([]);
	const index = buildRuntimeIndexFromRuns(effectiveRuns);
	stateIndexCache.set(state, index);
	return index;
}

/** Lazily synchronize `index.prefixVisible` up to `index.effectiveRuns.length` starting from `prefixDirtyFrom`. */
function ensurePrefixVisible(index: RichTextRuntimeIndex): Int32Array {
	const runs = index.effectiveRuns;
	const rLen = runs.length;
	const needed = rLen + 1;
	let prefix = index.prefixVisible;
	if (prefix.length < needed) {
		const next = new Int32Array(Math.max(16, needed * 2));
		const validCopy = Math.min(index.prefixDirtyFrom, prefix.length);
		if (validCopy > 0) {
			next.set(prefix.subarray(0, validCopy));
		}
		prefix = next;
		index.prefixVisible = next;
	}
	let start = index.prefixDirtyFrom;
	if (start <= rLen) {
		if (start <= 0) {
			prefix[0] = 0;
			start = 1;
		}
		let acc = prefix[start - 1];
		for (let i = start - 1; i < rLen; i += 1) {
			const run = runs[i];
			if (!run.deleted) acc += run.len;
			prefix[i + 1] = acc;
		}
		index.prefixDirtyFrom = rLen + 1;
	}
	return prefix;
}

/** Rebuild `index.byAuthor` and `index.authorMaxSeq` cleanly from `runs` after rare multi-split/conflict/bulk mutations. */
function rebuildByAuthorFromRuns(index: RichTextRuntimeIndex, runs: readonly YataRun[]): void {
	index.byAuthor.clear();
	index.overlapAuthors.clear();
	index.authorMaxSeq.clear();
	index.lastRunByAuthor.clear();
	for (let i = 0; i < runs.length; i += 1) {
		const run = runs[i];
		const author = run.id[0];
		const endSeq = run.id[1] + run.len;
		const prevMax = index.authorMaxSeq.get(author);
		if (prevMax === undefined || endSeq > prevMax) {
			index.authorMaxSeq.set(author, endSeq);
			index.lastRunByAuthor.set(author, i);
		}
		let list = index.byAuthor.get(author);
		if (list === undefined) {
			list = [i];
			index.byAuthor.set(author, list);
		} else {
			list.push(i);
		}
	}
	for (const [author, list] of index.byAuthor.entries()) {
		if (list.length > 1) {
			let sorted = true;
			for (let i = 1; i < list.length; i += 1) {
				const prevSeq = runs[list[i - 1]].id[1];
				const curSeq = runs[list[i]].id[1];
				if (prevSeq > curSeq || (prevSeq === curSeq && list[i - 1] > list[i])) {
					sorted = false;
					break;
				}
			}
			if (!sorted) {
				list.sort((a, b) => runs[a].id[1] - runs[b].id[1] || a - b);
			}
			for (let i = 1; i < list.length; i += 1) {
				const prev = runs[list[i - 1]];
				const cur = runs[list[i]];
				if (prev.id[1] + prev.len > cur.id[1]) {
					index.overlapAuthors.add(author);
					break;
				}
			}
		}
	}
}

/** Insert `runIdx` into `byAuthor.get(runs[runIdx].id[0])` keeping ascending `run.id[1]` order (O(1) on monotone seq). */
function insertRunIdxIntoByAuthor(byAuthor: Map<string, number[]>, runs: readonly YataRun[], runIdx: number): void {
	const run = runs[runIdx];
	const author = run.id[0];
	const seq = run.id[1];
	const list = byAuthor.get(author);
	if (list === undefined) {
		byAuthor.set(author, [runIdx]);
		return;
	}
	const len = list.length;
	if (len === 0 || runs[list[len - 1]].id[1] < seq) {
		list.push(runIdx);
		return;
	}
	let lo = 0;
	let hi = len;
	while (lo < hi) {
		const mid = (lo + hi) >>> 1;
		if (runs[list[mid]].id[1] < seq) lo = mid + 1;
		else hi = mid;
	}
	list.splice(lo, 0, runIdx);
}

/** Shift all run indices strictly `>= fromIdx` in `byAuthor` (and `lastRunByAuthor`) by `delta`. */
function shiftIndexEntries(index: RichTextRuntimeIndex, fromIdx: number, delta: number): void {
	if (delta === 0) return;
	for (const list of index.byAuthor.values()) {
		for (let i = 0; i < list.length; i += 1) {
			const v = list[i];
			if (v >= fromIdx) list[i] = v + delta;
		}
	}
	for (const [author, rIdx] of index.lastRunByAuthor.entries()) {
		if (rIdx >= fromIdx) {
			index.lastRunByAuthor.set(author, rIdx + delta);
		}
	}
}

/** Find run index containing `[author, seq]` using linear scan (small) or author map. */
function findRunContainingInArray(runs: readonly YataRun[], id: RichTextItemId): number {
	const targetAuthor = id[0];
	const targetSeq = id[1];
	for (let i = 0; i < runs.length; i += 1) {
		const run = runs[i];
		if (run.id[0] === targetAuthor && targetSeq >= run.id[1] && targetSeq < run.id[1] + run.len) {
			return i;
		}
	}
	return -1;
}

/** Check whether `[author, startSeq, startSeq + len)` overlaps any existing run of `author` in `runs` (linear). */
function hasOverlappingRunInArray(runs: readonly YataRun[], author: string, startSeq: number, len: number): boolean {
	const endSeq = startSeq + len;
	for (let i = 0; i < runs.length; i += 1) {
		const run = runs[i];
		if (run.id[0] === author && run.id[1] < endSeq && run.id[1] + run.len > startSeq) {
			return true;
		}
	}
	return false;
}

/** Check whether `[author, startSeq, startSeq + len)` overlaps any existing run of `author` using `byAuthor` (O(log K)). */
function hasOverlappingRunIndexed(index: RichTextRuntimeIndex, author: string, startSeq: number, len: number): boolean {
	const list = index.byAuthor.get(author);
	if (list === undefined || list.length === 0) return false;
	const endSeq = startSeq + len;
	const runs = index.effectiveRuns;
	if (index.overlapAuthors.has(author)) {
		for (let i = 0; i < list.length; i += 1) {
			const run = runs[list[i]];
			if (run.id[1] >= endSeq) break;
			if (run.id[1] + run.len > startSeq) return true;
		}
		return false;
	}
	// Non-overlapping sorted intervals: binary search for the first run with `run.id[1] + run.len > startSeq`.
	let lo = 0;
	let hi = list.length;
	while (lo < hi) {
		const mid = (lo + hi) >>> 1;
		const run = runs[list[mid]];
		if (run.id[1] + run.len <= startSeq) lo = mid + 1;
		else hi = mid;
	}
	if (lo >= list.length) return false;
	return runs[list[lo]].id[1] < endSeq;
}

/** Find run index containing `[author, seq]` using verified O(1) cursor hint first, then O(log K) cached author binary search. */
function findRunContainingIndexed(index: RichTextRuntimeIndex, id: RichTextItemId): number {
	const targetAuthor = id[0];
	const targetSeq = id[1];
	const runs = index.effectiveRuns;
	if (index.overlapAuthors.has(targetAuthor)) {
		// Deterministic lowest-runIdx lookup for externally crafted overlapping states (never cache-history dependent!).
		const list = index.byAuthor.get(targetAuthor);
		if (list === undefined || list.length === 0) return -1;
		let best = -1;
		for (let i = 0; i < list.length; i += 1) {
			const runIdx = list[i];
			const run = runs[runIdx];
			if (run.id[1] > targetSeq) break;
			if (targetSeq < run.id[1] + run.len && (best < 0 || runIdx < best)) {
				best = runIdx;
			}
		}
		return best;
	}
	const hint = index.lastRunByAuthor.get(targetAuthor);
	if (hint !== undefined && hint >= 0 && hint < runs.length) {
		const hr = runs[hint];
		if (hr.id[0] === targetAuthor && targetSeq >= hr.id[1] && targetSeq < hr.id[1] + hr.len) {
			return hint;
		}
	}
	const list = index.byAuthor.get(targetAuthor);
	if (list === undefined || list.length === 0) return -1;
	let lo = 0;
	let hi = list.length - 1;
	while (lo <= hi) {
		const mid = (lo + hi) >>> 1;
		const runIdx = list[mid];
		const run = runs[runIdx];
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
	const run = runs[runIdx];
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
	if (idx > 0 && idx < runs.length && canCoalesceRuns(runs[idx - 1], runs[idx])) {
		runs.splice(idx - 1, 2, mergeTwoRuns(runs[idx - 1], runs[idx]));
		idx -= 1;
	}
	if (idx >= 0 && idx + 1 < runs.length && canCoalesceRuns(runs[idx], runs[idx + 1])) {
		runs.splice(idx, 2, mergeTwoRuns(runs[idx], runs[idx + 1]));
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
		const run = state.runs[i];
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
	const run = index.effectiveRuns[runIdx];
	const prefix = ensurePrefixVisible(index);
	const beforeRun = prefix[runIdx];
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
	const k = index.lastVisRunIdx;
	if (k >= 0 && k < runs.length && k < index.prefixDirtyFrom) {
		const r = runs[k];
		if (!r.deleted && visOffset >= index.lastVisRunStart && visOffset < index.lastVisRunEnd) {
			return r.text.charCodeAt(visOffset - index.lastVisRunStart);
		}
	}
	const prefix = ensurePrefixVisible(index);
	let lo = 0;
	let hi = runs.length - 1;
	while (lo < hi) {
		const mid = (lo + hi + 1) >>> 1;
		if (prefix[mid] <= visOffset) {
			lo = mid;
		} else {
			hi = mid - 1;
		}
	}
	while (lo < runs.length && (runs[lo].deleted || prefix[lo] + runs[lo].len <= visOffset)) {
		lo += 1;
	}
	const run = runs[lo];
	index.lastVisRunIdx = lo;
	index.lastVisRunStart = prefix[lo];
	index.lastVisRunEnd = prefix[lo] + run.len;
	return run.text.charCodeAt(visOffset - prefix[lo]);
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
		const run = state.runs[i];
		if (run.id[0] === author) {
			const end = run.id[1] + run.len;
			if (end > next) next = end;
		}
	}
	for (let i = 0; i < state.markOps.length; i += 1) {
		const op = state.markOps[i];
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
		const len = markAttrsCharLength(state.base.marks[i].attrs);
		if (len > 0) {
			storedAttrSum += len;
			if (len > maxAttr) maxAttr = len;
		}
	}
	if (state.base.boundaryMarks !== undefined) {
		for (let i = 0; i < state.base.boundaryMarks.length; i += 1) {
			const bm = state.base.boundaryMarks[i];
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
		const op = state.markOps[i];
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
		total += markAttrsCharLength(state.base.marks[i].attrs);
	}
	for (let i = 0; i < state.markOps.length; i += 1) {
		total += markAttrsCharLength(state.markOps[i].attrs);
	}
	return total;
}

/** Locate the YATA character ID at visible character index `visOffset` (`0 <= visOffset < visibleLength`). */
export function getItemIdAtVisibleOffset(state: RichTextState, visOffset: number): RichTextItemId | null {
	const index = getRuntimeIndex(state);
	if (visOffset < 0 || visOffset >= index.visibleLength) return null;
	const runs = index.effectiveRuns;
	const k = index.lastVisRunIdx;
	if (k >= 0 && k < runs.length && k < index.prefixDirtyFrom) {
		const r = runs[k];
		if (!r.deleted && visOffset >= index.lastVisRunStart && visOffset < index.lastVisRunEnd) {
			return Object.freeze([r.id[0], r.id[1] + (visOffset - index.lastVisRunStart)] as const);
		}
	}
	// Binary search `prefixVisible` for the last run with `prefixVisible[i] <= visOffset` that is not deleted.
	const prefix = ensurePrefixVisible(index);
	let lo = 0;
	let hi = runs.length - 1;
	while (lo < hi) {
		const mid = (lo + hi + 1) >>> 1;
		if (prefix[mid] <= visOffset) {
			lo = mid;
		} else {
			hi = mid - 1;
		}
	}
	// If runs[lo] is deleted, advance right until we find the non-deleted run covering visOffset.
	while (lo < runs.length && (runs[lo].deleted || prefix[lo] + runs[lo].len <= visOffset)) {
		lo += 1;
	}
	if (lo >= runs.length) return null;
	const run = runs[lo];
	const start = prefix[lo];
	index.lastVisRunIdx = lo;
	index.lastVisRunStart = start;
	index.lastVisRunEnd = start + run.len;
	const delta = visOffset - start;
	return Object.freeze([run.id[0], run.id[1] + delta] as const);
}

/**
 * Combined O(1) cursor / single O(log R) binary search for both surrogate-aligned visible offset
 * and exact YATA `(originLeft, originRight)` (replaces 3 separate binary searches in `buildInsertOp`!).
 */
export function getAlignedInsertContextAtOffset(
	state: RichTextState,
	offset: number
): Readonly<{ clamped: number; originLeft: RichTextItemId | null; originRight: RichTextItemId | null }> {
	const safeOffset = assertSafeIntegerOffset(offset, "insert offset");
	const index = getRuntimeIndex(state);
	const runs = index.effectiveRuns;
	const visLen = index.visibleLength;
	if (runs.length === 0 || visLen === 0) {
		if (runs.length === 0) {
			return { clamped: 0, originLeft: null, originRight: null };
		}
		const firstRun = runs[0];
		return {
			clamped: 0,
			originLeft: null,
			originRight: Object.freeze([firstRun.id[0], firstRun.id[1]] as const),
		};
	}
	let clamped = safeOffset <= 0 ? 0 : safeOffset >= visLen ? visLen : safeOffset;
	if (clamped === 0) {
		const firstRun = runs[0];
		return {
			clamped: 0,
			originLeft: null,
			originRight: Object.freeze([firstRun.id[0], firstRun.id[1]] as const),
		};
	}
	// Fast path 1: end-of-document append (`clamped === visLen`), O(1) without touching `prefixVisible`!
	if (clamped === visLen) {
		let lastLive = runs.length - 1;
		while (lastLive >= 0 && runs[lastLive].deleted) {
			lastLive -= 1;
		}
		if (lastLive >= 0) {
			const leftRun = runs[lastLive];
			const originLeft = Object.freeze([leftRun.id[0], leftRun.id[1] + leftRun.len - 1] as const);
			const originRight =
				lastLive + 1 < runs.length
					? Object.freeze([runs[lastLive + 1].id[0], runs[lastLive + 1].id[1]] as const)
					: null;
			if (lastLive === runs.length - 1) {
				index.lastVisRunIdx = lastLive;
				index.lastVisRunStart = visLen - leftRun.len;
				index.lastVisRunEnd = visLen;
			}
			return { clamped, originLeft, originRight };
		}
	}
	// Fast path 2: sequential cursor hit inside `lastVisRunIdx` (O(1), zero binary searches!).
	const k = index.lastVisRunIdx;
	if (k >= 0 && k < runs.length && k < index.prefixDirtyFrom) {
		const leftRun = runs[k];
		if (!leftRun.deleted && clamped > index.lastVisRunStart && clamped <= index.lastVisRunEnd) {
			let delta = clamped - 1 - index.lastVisRunStart;
			const prevCode = leftRun.text.charCodeAt(delta);
			if (prevCode >= 0xd800 && prevCode <= 0xdbff) {
				// Rare high-surrogate boundary check: verify if next visible char is low surrogate.
				const nextCode =
					delta + 1 < leftRun.len ? leftRun.text.charCodeAt(delta + 1) : getCharCodeAtVisibleOffset(state, clamped);
				if (nextCode >= 0xdc00 && nextCode <= 0xdfff) {
					clamped -= 1;
					if (clamped === 0) {
						const firstRun = runs[0];
						return {
							clamped: 0,
							originLeft: null,
							originRight: Object.freeze([firstRun.id[0], firstRun.id[1]] as const),
						};
					}
					if (delta === 0) {
						// Stepped into previous run; fall through to exact binary search below.
						clamped = alignVisibleOffset(state, clamped);
						const origins = getInsertOriginsAtOffset(state, clamped);
						return { clamped, originLeft: origins.originLeft, originRight: origins.originRight };
					}
					delta -= 1;
				}
			}
			const originLeft = Object.freeze([leftRun.id[0], leftRun.id[1] + delta] as const);
			let originRight: RichTextItemId | null;
			if (delta + 1 < leftRun.len) {
				originRight = Object.freeze([leftRun.id[0], leftRun.id[1] + delta + 1] as const);
			} else if (k + 1 < runs.length) {
				const nextRun = runs[k + 1];
				originRight = Object.freeze([nextRun.id[0], nextRun.id[1]] as const);
			} else {
				originRight = null;
			}
			return { clamped, originLeft, originRight };
		}
	}
	// General path: single O(log R) binary search for `clamped - 1` + surrogate check!
	const prefix = ensurePrefixVisible(index);
	let visTarget = clamped - 1;
	let lo = 0;
	let hi = runs.length - 1;
	while (lo < hi) {
		const mid = (lo + hi + 1) >>> 1;
		if (prefix[mid] <= visTarget) {
			lo = mid;
		} else {
			hi = mid - 1;
		}
	}
	while (lo < runs.length && (runs[lo].deleted || prefix[lo] + runs[lo].len <= visTarget)) {
		lo += 1;
	}
	let leftRun = runs[lo];
	let delta = visTarget - prefix[lo];
	const prevCode = leftRun.text.charCodeAt(delta);
	if (prevCode >= 0xd800 && prevCode <= 0xdbff && clamped < visLen) {
		let nextCode: number;
		if (delta + 1 < leftRun.len) {
			nextCode = leftRun.text.charCodeAt(delta + 1);
		} else {
			let nextLive = lo + 1;
			while (nextLive < runs.length && runs[nextLive].deleted) nextLive += 1;
			nextCode = nextLive < runs.length ? runs[nextLive].text.charCodeAt(0) : 0;
		}
		if (nextCode >= 0xdc00 && nextCode <= 0xdfff) {
			clamped -= 1;
			if (clamped === 0) {
				const firstRun = runs[0];
				return {
					clamped: 0,
					originLeft: null,
					originRight: Object.freeze([firstRun.id[0], firstRun.id[1]] as const),
				};
			}
			visTarget = clamped - 1;
			if (delta > 0) {
				delta -= 1;
			} else {
				let prevLive = lo - 1;
				while (prevLive >= 0 && runs[prevLive].deleted) prevLive -= 1;
				lo = prevLive;
				leftRun = runs[lo];
				delta = leftRun.len - 1;
			}
		}
	}
	index.lastVisRunIdx = lo;
	index.lastVisRunStart = prefix[lo];
	index.lastVisRunEnd = prefix[lo] + leftRun.len;
	const originLeft = Object.freeze([leftRun.id[0], leftRun.id[1] + delta] as const);
	let originRight: RichTextItemId | null;
	if (delta + 1 < leftRun.len) {
		originRight = Object.freeze([leftRun.id[0], leftRun.id[1] + delta + 1] as const);
	} else if (lo + 1 < runs.length) {
		const nextRun = runs[lo + 1];
		originRight = Object.freeze([nextRun.id[0], nextRun.id[1]] as const);
	} else {
		originRight = null;
	}
	return { clamped, originLeft, originRight };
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
		const firstRun = runs[0];
		return Object.freeze({
			originLeft: null,
			originRight: Object.freeze([firstRun.id[0], firstRun.id[1]] as const),
		});
	}
	// Locate the exact `(runIdx, delta)` of the visible character at `clamped - 1`.
	const visTarget = clamped - 1;
	const prefix = ensurePrefixVisible(index);
	let lo = 0;
	let hi = runs.length - 1;
	while (lo < hi) {
		const mid = (lo + hi + 1) >>> 1;
		if (prefix[mid] <= visTarget) {
			lo = mid;
		} else {
			hi = mid - 1;
		}
	}
	while (lo < runs.length && (runs[lo].deleted || prefix[lo] + runs[lo].len <= visTarget)) {
		lo += 1;
	}
	const leftRun = runs[lo];
	index.lastVisRunIdx = lo;
	index.lastVisRunStart = prefix[lo];
	index.lastVisRunEnd = prefix[lo] + leftRun.len;
	const delta = visTarget - prefix[lo];
	const originLeft = Object.freeze([leftRun.id[0], leftRun.id[1] + delta] as const);
	let originRight: RichTextItemId | null;
	if (delta + 1 < leftRun.len) {
		originRight = Object.freeze([leftRun.id[0], leftRun.id[1] + delta + 1] as const);
	} else if (lo + 1 < runs.length) {
		const nextRun = runs[lo + 1];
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
	const runs = index.effectiveRuns;
	// Fast path: deleting a suffix slice at the very end of the document (e.g. single-char backspace!), O(1) without touching `prefixVisible`!
	if (to === index.visibleLength) {
		let lastLive = runs.length - 1;
		while (lastLive >= 0 && runs[lastLive].deleted) {
			lastLive -= 1;
		}
		if (lastLive >= 0) {
			const run = runs[lastLive];
			const sliceLen = to - from;
			if (sliceLen <= run.len) {
				const sliceStart = run.len - sliceLen;
				if (lastLive === runs.length - 1) {
					index.lastVisRunIdx = lastLive;
					index.lastVisRunStart = index.visibleLength - run.len;
					index.lastVisRunEnd = index.visibleLength;
				}
				return Object.freeze([Object.freeze([run.id[0], run.id[1] + sliceStart, sliceLen] as const)]);
			}
		}
	}
	// Fast path 2: slice fully inside `lastVisRunIdx` (O(1)!).
	const k = index.lastVisRunIdx;
	if (k >= 0 && k < runs.length && k < index.prefixDirtyFrom) {
		const run = runs[k];
		if (!run.deleted && from >= index.lastVisRunStart && to <= index.lastVisRunEnd) {
			const sliceStart = from - index.lastVisRunStart;
			return Object.freeze([Object.freeze([run.id[0], run.id[1] + sliceStart, to - from] as const)]);
		}
	}
	const targets: RichTextDeleteTarget[] = [];
	const prefix = ensurePrefixVisible(index);
	// Binary search first run where visible end > from.
	let lo = 0;
	let hi = runs.length;
	while (lo < hi) {
		const mid = (lo + hi) >>> 1;
		const run = runs[mid];
		const runEnd = prefix[mid] + (run.deleted ? 0 : run.len);
		if (runEnd <= from) {
			lo = mid + 1;
		} else {
			hi = mid;
		}
	}
	for (let i = lo; i < runs.length; i += 1) {
		const run = runs[i];
		const runStart = prefix[i];
		if (runStart >= to) break;
		if (run.deleted) continue;
		const runEnd = runStart + run.len;
		const sliceStart = Math.max(from, runStart) - runStart;
		const sliceEnd = Math.min(to, runEnd) - runStart;
		if (sliceEnd > sliceStart) {
			targets.push(Object.freeze([run.id[0], run.id[1] + sliceStart, sliceEnd - sliceStart] as const));
			index.lastVisRunIdx = i;
			index.lastVisRunStart = runStart;
			index.lastVisRunEnd = runEnd;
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

type InsertIntegrationOutcome =
	| Readonly<{ changed: false }>
	| Readonly<{ changed: true; kind: "coalesce"; idx: number }>
	| Readonly<{ changed: true; kind: "insertSingle"; idx: number }>
	| Readonly<{ changed: true; kind: "splitAndInsert"; splitIdx: number }>
	| Readonly<{ changed: true; kind: "rebuild"; dirtyFrom: number; touchedIdx: number }>;

/**
 * Integrate a single YATA insert run into `runs` (mutates `runs` in-place on the caller's working copy).
 * Uses verified O(1) cursor hints + O(log K) `byAuthor` index when available, falling back cleanly to
 * exact YATA/Yjs conflict resolution with 100% bit-exact equivalence to cold uncached fold.
 */
function integrateInsertIntoRuns(
	runs: YataRun[],
	itemId: RichTextItemId,
	originLeft: RichTextItemId | null,
	originRight: RichTextItemId | null,
	text: string,
	prevIndex?: RichTextRuntimeIndex
): InsertIntegrationOutcome {
	if (text.length === 0) return { changed: false };
	const newLen = text.length;
	const itemAuthor = itemId[0];
	const itemSeq = itemId[1];

	// O(1) idempotency & overlap check via cached `authorMaxSeq` (falls back to O(log K) / linear interval check when seq < maxSeq).
	if (prevIndex !== undefined) {
		const maxSeq = prevIndex.authorMaxSeq.get(itemAuthor) ?? 0;
		if (itemSeq < maxSeq && hasOverlappingRunIndexed(prevIndex, itemAuthor, itemSeq, newLen)) {
			return { changed: false };
		}
	} else if (hasOverlappingRunInArray(runs, itemAuthor, itemSeq, newLen)) {
		return { changed: false };
	}

	// O(1) Verified Cursor Coalesce Fast Path (works at end OR anywhere in the middle of the document!):
	// Disabled for authors in `overlapAuthors` (legacy overlapping snapshots) so origin resolution stays 100% cache-history independent.
	const allowCursorCoalesce = prevIndex === undefined || !prevIndex.overlapAuthors.has(itemAuthor);
	if (
		allowCursorCoalesce &&
		originLeft !== null &&
		originLeft[0] === itemAuthor &&
		originLeft[1] === itemSeq - 1 &&
		runs.length > 0
	) {
		let k = prevIndex !== undefined ? (prevIndex.lastRunByAuthor.get(itemAuthor) ?? -1) : runs.length - 1;
		if (k < 0 || k >= runs.length || runs[k].id[0] !== itemAuthor || runs[k].id[1] + runs[k].len !== itemSeq) {
			k = runs.length - 1;
		}
		const target = runs[k];
		if (
			!target.deleted &&
			target.id[0] === itemAuthor &&
			target.id[1] + target.len === itemSeq &&
			itemIdsEqual(target.originRight, originRight)
		) {
			const emptyInterval =
				originRight === null
					? k === runs.length - 1
					: k + 1 < runs.length && runs[k + 1].id[0] === originRight[0] && runs[k + 1].id[1] === originRight[1];
			const noRightCoalesce = k + 1 >= runs.length || runs[k + 1].id[0] !== itemAuthor;
			if (emptyInterval && noRightCoalesce) {
				runs[k] = Object.freeze({
					id: target.id,
					len: target.len + newLen,
					text: target.text + text,
					originLeft: target.originLeft,
					originRight: target.originRight,
					deleted: false,
				});
				return { changed: true, kind: "coalesce", idx: k };
			}
		}
	}

	// Locate `originLeft` and `originRight` BEFORE mutating `runs` so `prevIndex` stays 100% valid for O(1)/O(log K) lookups!
	let leftIdx = -1;
	if (originLeft !== null) {
		leftIdx =
			prevIndex !== undefined
				? findRunContainingIndexed(prevIndex, originLeft)
				: findRunContainingInArray(runs, originLeft);
	}
	let preRightIdx = -1;
	if (originRight !== null) {
		const canUseAdjacentRightHint = prevIndex === undefined || !prevIndex.overlapAuthors.has(originRight[0]);
		// Check adjacent runs first (O(1) hit for non-conflicting mid-doc inserts!).
		if (canUseAdjacentRightHint && leftIdx >= 0) {
			const lr = runs[leftIdx];
			if (lr.id[0] === originRight[0] && originRight[1] >= lr.id[1] && originRight[1] < lr.id[1] + lr.len) {
				preRightIdx = leftIdx;
			} else if (leftIdx + 1 < runs.length) {
				const nr = runs[leftIdx + 1];
				if (nr.id[0] === originRight[0] && originRight[1] >= nr.id[1] && originRight[1] < nr.id[1] + nr.len) {
					preRightIdx = leftIdx + 1;
				}
			}
		} else if (canUseAdjacentRightHint && runs.length > 0) {
			const r0 = runs[0];
			if (r0.id[0] === originRight[0] && originRight[1] >= r0.id[1] && originRight[1] < r0.id[1] + r0.len) {
				preRightIdx = 0;
			}
		}
		if (preRightIdx < 0) {
			preRightIdx =
				prevIndex !== undefined
					? findRunContainingIndexed(prevIndex, originRight)
					: findRunContainingInArray(runs, originRight);
		}
	}

	// Split at `originLeft` (so `runs[leftIdx]` ends exactly at `originLeft`).
	let didSplitLeft = false;
	let earliestMutatedIdx = runs.length;
	if (leftIdx >= 0 && originLeft !== null) {
		const leftRun = runs[leftIdx];
		const offsetInLeft = originLeft[1] - leftRun.id[1];
		if (offsetInLeft < leftRun.len - 1) {
			splitRunInPlace(runs, leftIdx, offsetInLeft + 1);
			didSplitLeft = true;
			if (leftIdx < earliestMutatedIdx) earliestMutatedIdx = leftIdx;
		}
	}

	// Resolve and split at `originRight` (so `runs[rightIdx]` starts exactly at `originRight`).
	let rightIdx = runs.length;
	let didSplitRight = false;
	if (originRight !== null && preRightIdx >= 0) {
		let foundRight: number;
		if (!didSplitLeft) {
			foundRight = preRightIdx;
		} else if (preRightIdx > leftIdx) {
			foundRight = preRightIdx + 1;
		} else if (preRightIdx < leftIdx) {
			foundRight = preRightIdx;
		} else if (originLeft !== null && originRight[1] > originLeft[1]) {
			foundRight = leftIdx + 1;
		} else {
			foundRight = findRunContainingInArray(runs, originRight);
		}
		if (foundRight >= 0) {
			const rightRun = runs[foundRight];
			const offsetInRight = originRight[1] - rightRun.id[1];
			if (offsetInRight > 0) {
				splitRunInPlace(runs, foundRight, offsetInRight);
				if (foundRight < earliestMutatedIdx) earliestMutatedIdx = foundRight;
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
	let dest = leftIdx + 1;
	if (rightIdx > leftIdx + 1) {
		const canUsePrevIndex = prevIndex !== undefined && !didSplitLeft && !didSplitRight;
		let scanByAuthor: Map<string, number[]> | undefined;
		if (!canUsePrevIndex && rightIdx - leftIdx > 16) {
			scanByAuthor = new Map<string, number[]>();
			for (let k = 0; k < runs.length; k += 1) {
				const author = runs[k].id[0];
				let list = scanByAuthor.get(author);
				if (list === undefined) {
					list = [];
					scanByAuthor.set(author, list);
				}
				list.push(k);
			}
			for (const list of scanByAuthor.values()) {
				if (list.length > 1) {
					list.sort((a, b) => runs[a].id[1] - runs[b].id[1]);
				}
			}
		}
		const lookupRunIdx = (id: RichTextItemId): number => {
			if (canUsePrevIndex) {
				return findRunContainingIndexed(prevIndex, id);
			}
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
				const runIdx = list[mid];
				const run = runs[runIdx];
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

		for (let i = leftIdx + 1; i < rightIdx; i += 1) {
			const o = runs[i];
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
	const survivingIdx = coalesceAround(runs, dest);
	rightAfterDest -= beforeLen - runs.length;
	// Re-canonicalize any temporary split at leftIdx or rightIdx if the new item did not land inside that split!
	if (didSplitLeft && leftIdx >= 0 && leftIdx + 1 < runs.length) {
		const lenBeforeLeft = runs.length;
		const leftMerged = coalesceAround(runs, leftIdx);
		if (leftMerged < earliestMutatedIdx) earliestMutatedIdx = leftMerged;
		rightAfterDest -= lenBeforeLeft - runs.length;
	}
	if (didSplitRight && rightAfterDest > 0 && rightAfterDest < runs.length) {
		const rightMerged = coalesceAround(runs, rightAfterDest);
		if (rightMerged < earliestMutatedIdx) earliestMutatedIdx = rightMerged;
	}
	if (!didSplitLeft && !didSplitRight && runs.length === beforeLen) {
		return { changed: true, kind: "insertSingle", idx: dest };
	}
	if (didSplitLeft && !didSplitRight && dest === leftIdx + 1 && runs.length === beforeLen && runs[dest] === newRun) {
		return { changed: true, kind: "splitAndInsert", splitIdx: leftIdx };
	}
	return {
		changed: true,
		kind: "rebuild",
		dirtyFrom: Math.max(0, Math.min(earliestMutatedIdx, dest, survivingIdx)),
		touchedIdx: Math.min(survivingIdx, runs.length - 1),
	};
}

type DeleteIntegrationOutcome =
	| Readonly<{ changed: false }>
	| Readonly<{ changed: true; kind: "backspaceShift"; idx: number; deletedChars: number }>
	| Readonly<{ changed: true; kind: "inPlaceDelete"; idx: number; deletedChars: number }>
	| Readonly<{
			changed: true;
			kind: "authorRangePatch";
			author: string;
			oldFrom: number;
			oldTo: number;
			newCount: number;
			deletedChars: number;
	  }>
	| Readonly<{ changed: true; kind: "rebuild"; dirtyFrom: number; deletedChars: number; touchedIdx: number }>;

/**
 * Apply a single delete target `[author, startSeq, len]` using `prevIndex` when it falls within a single run
 * (handles 0/1/2 splits AND 0/1/2 coalesces with exact O(1)/incremental `byAuthor` patch!).
 * Returns `null` if the target spans multiple runs and should use the multi-run path.
 */
function tryIndexedSingleRunDelete(
	runs: YataRun[],
	author: string,
	startSeq: number,
	len: number,
	prevIndex: RichTextRuntimeIndex
): DeleteIntegrationOutcome | null {
	if (len <= 0) return { changed: false };
	if (prevIndex.overlapAuthors.has(author)) return null;
	const endSeq = startSeq + len;
	let singleIdx = -1;
	const hint = prevIndex.lastRunByAuthor.get(author);
	if (hint !== undefined && hint >= 0 && hint < runs.length) {
		const hr = runs[hint];
		if (hr.id[0] === author && startSeq >= hr.id[1] && endSeq <= hr.id[1] + hr.len) {
			singleIdx = hint;
		}
	}
	if (singleIdx < 0) {
		const list = prevIndex.byAuthor.get(author);
		if (list === undefined || list.length === 0) return { changed: false };
		let lo = 0;
		let hi = list.length;
		while (lo < hi) {
			const mid = (lo + hi) >>> 1;
			const r = runs[list[mid]];
			if (r.id[1] + r.len <= startSeq) lo = mid + 1;
			else hi = mid;
		}
		if (lo >= list.length) return { changed: false };
		const candIdx = list[lo];
		const cand = runs[candIdx];
		if (cand.id[1] >= endSeq) return { changed: false };
		if (startSeq >= cand.id[1] && endSeq <= cand.id[1] + cand.len) {
			singleIdx = candIdx;
		} else {
			return null;
		}
	}

	const run = runs[singleIdx];
	if (run.deleted) return { changed: false };
	const runStart = run.id[1];
	const runEnd = runStart + run.len;

	// Subcase A: O(1) Sequential Backspace Fast Path (last char of live `runs[singleIdx]` shifts into deleted `runs[singleIdx + 1]`)!
	if (len === 1 && run.len > 1 && startSeq === runEnd - 1 && singleIdx + 1 < runs.length) {
		const next = runs[singleIdx + 1];
		if (
			next.deleted &&
			next.id[0] === author &&
			next.id[1] === endSeq &&
			next.originLeft !== null &&
			next.originLeft[0] === author &&
			next.originLeft[1] === startSeq &&
			itemIdsEqual(run.originRight, next.originRight)
		) {
			const leftLen = run.len - 1;
			runs[singleIdx] = Object.freeze({
				id: run.id,
				len: leftLen,
				text: run.text.slice(0, leftLen),
				originLeft: run.originLeft,
				originRight: run.originRight,
				deleted: false,
			});
			runs[singleIdx + 1] = Object.freeze({
				id: Object.freeze([author, startSeq] as const),
				len: next.len + 1,
				text: run.text.slice(leftLen) + next.text,
				originLeft: Object.freeze([author, startSeq - 1] as const),
				originRight: next.originRight,
				deleted: true,
			});
			return { changed: true, kind: "backspaceShift", idx: singleIdx, deletedChars: 1 };
		}
	}

	// Subcase B: Exact single-run delete (handles ANY combination of 0/1/2 splits and 0/1/2 neighbor coalesces!).
	const origRunsLen = runs.length;
	let targetIdx = singleIdx;
	if (startSeq > runStart) {
		splitRunInPlace(runs, targetIdx, startSeq - runStart);
		targetIdx += 1;
	}
	const cur = runs[targetIdx];
	if (endSeq < cur.id[1] + cur.len) {
		splitRunInPlace(runs, targetIdx, endSeq - cur.id[1]);
	}
	const delRun = runs[targetIdx];
	runs[targetIdx] = Object.freeze({
		id: delRun.id,
		len: delRun.len,
		text: delRun.text,
		originLeft: delRun.originLeft,
		originRight: delRun.originRight,
		deleted: true,
	});
	const lenBeforeCoalesce = runs.length;
	const survivingIdx = coalesceAround(runs, targetIdx);
	const mergedCount = lenBeforeCoalesce - runs.length;
	const mergedLeft = survivingIdx < targetIdx;
	const mergedRight = mergedCount > (mergedLeft ? 1 : 0);
	const deltaRuns = runs.length - origRunsLen;
	if (deltaRuns === 0 && !mergedLeft && !mergedRight && startSeq === runStart && endSeq === runEnd) {
		return { changed: true, kind: "inPlaceDelete", idx: singleIdx, deletedChars: len };
	}
	const oldFrom = mergedLeft ? singleIdx - 1 : singleIdx;
	const oldTo = mergedRight ? singleIdx + 2 : singleIdx + 1;
	const newCount = oldTo - oldFrom + deltaRuns;
	return {
		changed: true,
		kind: "authorRangePatch",
		author,
		oldFrom,
		oldTo,
		newCount,
		deletedChars: len,
	};
}

/** Tombstone every character covered by `targets` in `runs` using verified O(1) cursor / O(log K) author index or O(R + T log T) bulk pass. */
function integrateDeleteIntoRuns(
	runs: YataRun[],
	targets: readonly RichTextDeleteTarget[],
	prevIndex?: RichTextRuntimeIndex
): DeleteIntegrationOutcome {
	if (targets.length === 0 || runs.length === 0) return { changed: false };

	// Fast path for single-target delete (99%+ of interactive keystrokes/backspaces!) when `prevIndex` is available.
	if (targets.length === 1 && prevIndex !== undefined) {
		const [author, startSeq, len] = targets[0];
		const singleRes = tryIndexedSingleRunDelete(runs, author, startSeq, len, prevIndex);
		if (singleRes !== null) return singleRes;
	}

	if (targets.length <= 4) {
		let changed = false;
		let deletedChars = 0;
		let minDirty = runs.length;
		let lastTouched = 0;
		for (let t = 0; t < targets.length; t += 1) {
			const [author, startSeq, len] = targets[t];
			if (len <= 0) continue;
			const endSeq = startSeq + len;
			let i = 0;
			while (i < runs.length) {
				const run = runs[i];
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
					if (i < minDirty) minDirty = i;
					splitRunInPlace(runs, i, startSeq - runStart);
					i += 1;
					continue;
				}
				const current = runs[i];
				if (endSeq < current.id[1] + current.len) {
					splitRunInPlace(runs, i, endSeq - current.id[1]);
				}
				const targetRun = runs[i];
				runs[i] = Object.freeze({
					id: targetRun.id,
					len: targetRun.len,
					text: targetRun.text,
					originLeft: targetRun.originLeft,
					originRight: targetRun.originRight,
					deleted: true,
				});
				deletedChars += targetRun.len;
				if (i < minDirty) minDirty = i;
				const survivingIdx = coalesceAround(runs, i);
				if (survivingIdx < minDirty) minDirty = survivingIdx;
				lastTouched = survivingIdx;
				changed = true;
				i = survivingIdx + 1;
			}
		}
		if (!changed) return { changed: false };
		return {
			changed: true,
			kind: "rebuild",
			dirtyFrom: Math.max(0, minDirty),
			deletedChars,
			touchedIdx: lastTouched,
		};
	}

	// Bulk O(R + T log T) path: group targets by author, merge overlapping/adjacent intervals, then perform one linear pass over `runs`.
	const rawByAuthor = new Map<string, Array<[number, number]>>();
	for (let t = 0; t < targets.length; t += 1) {
		const [author, startSeq, len] = targets[t];
		if (len <= 0) continue;
		let list = rawByAuthor.get(author);
		if (list === undefined) {
			list = [];
			rawByAuthor.set(author, list);
		}
		list.push([startSeq, startSeq + len]);
	}
	if (rawByAuthor.size === 0) return { changed: false };

	const mergedByAuthor = new Map<string, readonly (readonly [number, number])[]>();
	for (const [author, list] of rawByAuthor.entries()) {
		list.sort((a, b) => a[0] - b[0]);
		const merged: Array<readonly [number, number]> = [];
		let curStart = list[0][0];
		let curEnd = list[0][1];
		for (let k = 1; k < list.length; k += 1) {
			const [s, e] = list[k];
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
		if (out.length > 0 && canCoalesceRuns(out[out.length - 1], run)) {
			const prev = out[out.length - 1];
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
	let deletedChars = 0;
	for (let i = 0; i < runs.length; i += 1) {
		const run = runs[i];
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
			if (intervals[mid][1] <= runStart) lo = mid + 1;
			else hi = mid;
		}
		if (lo >= intervals.length || intervals[lo][0] >= runEnd) {
			pushCoalesced(nextRuns, run);
			continue;
		}
		let pos = runStart;
		let curOriginLeft = run.originLeft;
		while (lo < intervals.length && intervals[lo][0] < runEnd && pos < runEnd) {
			const [ivStart, ivEnd] = intervals[lo];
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
				deletedChars += delLen;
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
		for (let i = 0; i < nextRuns.length; i += 1) runs.push(nextRuns[i]);
		return { changed: true, kind: "rebuild", dirtyFrom: 0, deletedChars, touchedIdx: 0 };
	}
	return { changed: false };
}

/** Insert a Peritext mark op into `markOps` in strict ascending `opId` order (idempotent). */
function insertMarkOpSorted(markOps: readonly PeritextMarkOp[], op: PeritextMarkOp): readonly PeritextMarkOp[] {
	// Binary search for exact insertion position.
	let lo = 0;
	let hi = markOps.length;
	while (lo < hi) {
		const mid = (lo + hi) >>> 1;
		const cmp = compareOpId(markOps[mid].opId, op.opId);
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
	const next = [...markOps];
	next.splice(lo, 0, op);
	return Object.freeze(next);
}

/** Check whether a YATA item ID is currently tombstoned (or absent -> treated as non-deleted). */
function isItemDeletedInIndex(index: RichTextRuntimeIndex, id: RichTextItemId | null): boolean {
	if (id === null) return false;
	const runIdx = findRunContainingIndexed(index, id);
	return runIdx >= 0 && index.effectiveRuns[runIdx].deleted;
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
		start.side === "start" ||
		(start.side === "after" && start.itemId !== null && !isItemDeletedInIndex(index, start.itemId));
	const expAfter =
		end.side === "end" || (end.itemId !== null && (end.side === "before" || isItemDeletedInIndex(index, end.itemId)));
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
		if (gapOpsByType !== undefined && extraGapCandidatesByType !== undefined) {
			let extras = extraGapCandidatesByType.get(op.markType);
			if (extras === undefined) {
				extras = new Set<number>();
				extraGapCandidatesByType.set(op.markType, extras);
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
		const span = orderedBaseMarks[i].span;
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
			const bm = state.base.boundaryMarks[i];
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
		const op = state.markOps[i];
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
			if (heap[parent] >= val) break;
			heap[idx] = heap[parent];
			idx = parent;
		}
		heap[idx] = val;
	};
	const heapPop = (heap: number[]): number => {
		const top = heap[0];
		const last = heap.pop();
		if (last !== undefined && heap.length > 0) {
			let idx = 0;
			const half = heap.length >>> 1;
			while (idx < half) {
				let child = (idx << 1) + 1;
				const right = child + 1;
				if (right < heap.length && heap[right] > heap[child]) child = right;
				if (last >= heap[child]) break;
				heap[idx] = heap[child];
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
			const op = ops[i];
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
			while (heap.length > 0 && ended[heap[0]] === 1) {
				heapPop(heap);
			}
			return heap.length > 0 ? heap[0] : -1;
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
			const topAdd = ops[topAddIdx];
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
				cell: {
					attrs: topAdd.attrs,
					expand: topAdd.expand,
					addStart: topAdd.start,
					addEnd: topAdd.end,
					rank: topAddIdx,
				},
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
				endPos < cell.addEnd || anyExpAfter || (cell.attrs === undefined && survivingAddRank > topUncondRemIdx);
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
			const curPos = events[evIdx].pos;
			const batchStart = evIdx;
			while (evIdx < events.length && events[evIdx].pos === curPos) {
				const ev = events[evIdx];
				if (!ev.isStart) {
					ended[ev.opIdx] = 1;
				}
				evIdx += 1;
			}
			// Max rank of all addMarks active strictly across `curPos` (`op.start < curPos && op.end > curPos`).
			const survivingAddRank = heapTopLive(addHeap);
			commitPendingInterval(curPos, survivingAddRank);

			for (let k = batchStart; k < evIdx; k += 1) {
				const ev = events[k];
				if (!ev.isStart) continue;
				const op = ops[ev.opIdx];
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

			const nextPos = evIdx < events.length ? events[evIdx].pos : curPos;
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
			if (typeSpans[i].rank < typeSpans[i - 1].rank) {
				hasRankInversion = true;
				break;
			}
		}
		let normalizedOrder: Map<number, number> | undefined;
		if (hasRankInversion) {
			const uniqueRanks = Array.from(new Set(typeSpans.map((s) => s.rank))).sort((a, b) => a - b);
			normalizedOrder = new Map<number, number>();
			for (let i = 0; i < uniqueRanks.length; i += 1) normalizedOrder.set(uniqueRanks[i], i);
		}
		for (let i = 0; i < typeSpans.length; i += 1) {
			const sp = typeSpans[i];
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
			const gapEvents: Array<{ readonly pos: number; readonly opIdx: number; readonly isStart: boolean }> = new Array(
				m * 2
			);
			const candidateSet = new Set<number>();
			for (let i = 0; i < m; i += 1) {
				const op = gOps[i];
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
				const sp = visSpans[i];
				endSpanAt.set(sp.end, sp);
				startSpanAt.set(sp.start, sp);
				candidateSet.add(sp.start);
				candidateSet.add(sp.end);
			}
			gapEvents.sort((a, b) => a.pos - b.pos);
			const candidates = Array.from(candidateSet)
				.filter((p) => p >= 0 && p <= visLen)
				.sort((a, b) => a - b);

			const gAddHeap: number[] = [];
			const gUncondRemHeap: number[] = [];
			const gCondRemByAttr = new Map<string, number[]>();
			const gEnded = new Uint8Array(m);
			const gTopLive = (heap: number[]): number => {
				while (heap.length > 0 && gEnded[heap[0]] === 1) heapPop(heap);
				return heap.length > 0 ? heap[0] : -1;
			};

			let geIdx = 0;
			let spScan = 0;
			for (let c = 0; c < candidates.length; c += 1) {
				const pos = candidates[c];
				while (geIdx < gapEvents.length && gapEvents[geIdx].pos <= pos) {
					const ev = gapEvents[geIdx];
					if (ev.isStart) {
						const op = gOps[ev.opIdx];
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
					const cand = gOps[topAddIdx];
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
				while (spScan < visSpans.length && visSpans[spScan].end <= pos) spScan += 1;
				let spanWinner: (typeof visSpans)[number] | undefined;
				if (spScan < visSpans.length && visSpans[spScan].start < pos && pos < visSpans[spScan].end) {
					spanWinner = visSpans[spScan];
				} else {
					const leftSp = endSpanAt.get(pos);
					const rightSp = startSpanAt.get(pos);
					const leftCovers =
						leftSp !== undefined && (leftSp.effectiveExpand === "after" || leftSp.effectiveExpand === "both");
					const rightCovers =
						rightSp !== undefined && (rightSp.effectiveExpand === "before" || rightSp.effectiveExpand === "both");
					if (leftCovers && rightCovers) {
						spanWinner = leftSp.rank > rightSp.rank ? leftSp : rightSp;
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
		const run = state.runs[i];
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
		authors[spans[0][0]] === "" &&
		spans[0][1] === 0 &&
		spans[0][2] === 0 &&
		spans[0][3] === state.base.text.length &&
		spans[0][3] === newVisibleLen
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
		compactedAttrChars += markAttrsCharLength(compactedMarks[i].attrs);
	}
	if (boundaryMarks !== undefined) {
		for (let i = 0; i < boundaryMarks.length; i += 1) {
			compactedAttrChars += markAttrsCharLength(boundaryMarks[i].attrs);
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

function namespaceDisplacedItemId(id: RichTextItemId, sourceEpoch: number): RichTextItemId;
function namespaceDisplacedItemId(id: RichTextItemId | null, sourceEpoch: number): RichTextItemId | null;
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
		const sp = spans[i];
		const author = remap.authors[sp[0]];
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
		const sp = list[mid];
		if (sp[1] + sp[3] <= oldIdx) {
			lo = mid + 1;
		} else {
			hi = mid;
		}
	}
	if (lo < list.length) {
		const sp = list[lo];
		if (oldIdx >= sp[1] && oldIdx < sp[1] + sp[3]) {
			return { exact: true, newIdx: sp[2] + (oldIdx - sp[1]) };
		}
		if (author === "") {
			if (deletedBias === "left") {
				if (lo > 0) {
					const prev = list[lo - 1];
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
		const last = list[list.length - 1];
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
		const sp = list[mid];
		if (sp[1] + sp[3] <= oldStart) {
			lo = mid + 1;
		} else {
			hi = mid;
		}
	}
	const out: RichTextDeleteTarget[] = [];
	for (let i = lo; i < list.length; i += 1) {
		const [, rOldStart, rNewStart, rLen] = list[i];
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
			const run = index.effectiveRuns[runIdx];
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
			return index.effectiveRuns[runIdx].originRight;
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
		originLeft =
			fallbackPos > 0 && baseLen > 0 ? Object.freeze(["", Math.min(fallbackPos, baseLen) - 1] as const) : null;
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
				const lOff = originLeft[1] - index.effectiveRuns[lRun].id[1];
				const rOff = originRight[1] - index.effectiveRuns[rRun].id[1];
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
	} else if (originLeft !== null && originLeft[0] !== "" && isRightBaseOrNull) {
		const gapK = getActiveBaseGap(targetState, originLeft, fallbackPos);
		const rightBase = originRight === null ? baseLen : originRight[1];
		if (rightBase !== gapK) {
			originRight = gapK < baseLen ? Object.freeze(["", gapK] as const) : null;
		}
	} else if (isLeftBaseOrNull && originRight !== null && originRight[0] !== "") {
		const gapK = getActiveBaseGap(targetState, originRight, fallbackPos);
		const leftBase = originLeft === null ? -1 : originLeft[1];
		if (leftBase !== gapK - 1) {
			originLeft = gapK > 0 ? Object.freeze(["", gapK - 1] as const) : null;
		}
	} else if (originLeft !== null && originRight !== null) {
		const gapL = getActiveBaseGap(targetState, originLeft, fallbackPos);
		const gapR = getActiveBaseGap(targetState, originRight, fallbackPos);
		if (gapL !== gapR) {
			originRight = gapL < baseLen ? Object.freeze(["", gapL] as const) : null;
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
		if (baseRunIndices[mid] <= r) lo = mid + 1;
		else hi = mid;
	}
	return lo < baseRunIndices.length ? index.effectiveRuns[baseRunIndices[lo]].id[1] : baseLen;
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
		const [author, startSeq, len] = coveredTargets[i];
		if (len <= 0) continue;
		const matches = translatePrevItemRange(targetState, author, startSeq, len, srcEpoch);
		for (let m = 0; m < matches.length; m += 1) {
			const match = matches[m];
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
					const run = runs[list[mid]];
					if (run.id[1] + run.len <= startSeq) lo = mid + 1;
					else hi = mid;
				}
				for (let k = lo; k < list.length; k += 1) {
					const runIdx = list[k];
					const run = runs[runIdx];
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
			const run = runs[i];
			if (!run.deleted) break;
			if (run.id[0] !== "") {
				out.push(Object.freeze([run.id[0], run.id[1], run.len] as const));
			}
		}
	}
	if (includeTrailing) {
		const trailing: RichTextDeleteTarget[] = [];
		for (let i = runs.length - 1; i >= 0; i -= 1) {
			const run = runs[i];
			if (!run.deleted) break;
			if (run.id[0] !== "") {
				trailing.push(Object.freeze([run.id[0], run.id[1], run.len] as const));
			}
		}
		for (let i = trailing.length - 1; i >= 0; i -= 1) {
			out.push(trailing[i]);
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
		const [obsAuthor, obsStart, obsLen] = observedDeletes[i];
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
			const [s, e] = coveredIntervals[i];
			if (s > cur) return newStart + (cur - oldStart);
			if (e > cur) cur = e;
		}
		return cur < oldEnd ? newStart + (cur - oldStart) : -1;
	}
	let cur = oldEnd;
	for (let i = coveredIntervals.length - 1; i >= 0; i -= 1) {
		const [s, e] = coveredIntervals[i];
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
		const [authorIdx, oldStart, newStart, len] = spans[i];
		if (newStart >= pos) break;
		const author = authors[authorIdx];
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
		const [authorIdx, oldStart, newStart, len] = spans[i];
		if (newStart + len <= pos) continue;
		const author = authors[authorIdx];
		if (author !== "") {
			const trim = Math.max(0, pos - newStart);
			const effLen = len - trim;
			const uncoveredStart = findUncoveredSpanEdge(
				author,
				oldStart + trim,
				newStart + trim,
				effLen,
				observedDeletes,
				"first"
			);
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
					const nonBaseEnd = findLastCompactedNonBaseEndBefore(
						targetState,
						srcEpoch,
						boundaryPos,
						observedBoundaryDeletes
					);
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
					const nonBaseStart = findFirstCompactedNonBaseStartAfter(
						targetState,
						srcEpoch,
						boundaryPos,
						observedBoundaryDeletes
					);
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
		const run = runs[list[mid]];
		if (run.id[1] + run.len <= startSeq) {
			lo = mid + 1;
		} else {
			hi = mid;
		}
	}
	if (lo >= list.length) return false;
	const candidate = runs[list[lo]];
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
		const [author, startSeq, len] = rawTargets[i];
		const compactedMatches = translatePrevItemRange(targetState, author, startSeq, len, sourceEpoch);
		for (let t = 0; t < compactedMatches.length; t += 1) {
			preserved.push(compactedMatches[t]);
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
				itemId: namespaceDisplacedItemId(op.itemId, srcEpoch),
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
			const resStart = rebaseMarkBoundaryAnchor(
				targetState,
				op.start,
				srcEpoch,
				start,
				expand,
				true,
				covered,
				false,
				op.opId[1]
			);
			const resEnd = rebaseMarkBoundaryAnchor(
				targetState,
				op.end,
				srcEpoch,
				end,
				expand,
				false,
				covered,
				false,
				op.opId[1]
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
			if (startAnchor.side === endAnchor.side && itemIdsEqual(startAnchor.itemId, endAnchor.itemId) && start >= end) {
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
			if (startAnchor.side === endAnchor.side && itemIdsEqual(startAnchor.itemId, endAnchor.itemId) && start >= end) {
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
			let insertSpec:
				| Readonly<{
						itemId: RichTextItemId;
						originLeft: RichTextItemId | null;
						originRight: RichTextItemId | null;
						text: string;
				  }>
				| undefined;
			if (op.insert !== undefined) {
				const { originLeft, originRight } = rebaseInsertOriginPair(
					targetState,
					op.insert.originLeft,
					op.insert.originRight,
					srcEpoch,
					start
				);
				insertSpec = Object.freeze({
					itemId: namespaceDisplacedItemId(op.insert.itemId, srcEpoch),
					originLeft,
					originRight,
					text: op.insert.text,
				});
			}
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

/** Apply an insert integration outcome directly onto an exclusively owned `RichTextRuntimeIndex`. */
function applyInsertedIndexMutation(
	index: RichTextRuntimeIndex,
	runs: readonly YataRun[],
	outcome: Exclude<InsertIntegrationOutcome, Readonly<{ changed: false }>>,
	itemId: RichTextItemId,
	addedLen: number
): void {
	index.effectiveRuns = runs;
	index.visibleLength += addedLen;
	index.totalRunChars += addedLen;
	const itemAuthor = itemId[0];
	const itemEndSeq = itemId[1] + addedLen;
	const prevMax = index.authorMaxSeq.get(itemAuthor) ?? 0;
	if (itemEndSeq > prevMax) index.authorMaxSeq.set(itemAuthor, itemEndSeq);

	if (outcome.kind === "coalesce") {
		const k = outcome.idx;
		index.lastRunByAuthor.set(itemAuthor, k);
		index.prefixDirtyFrom = Math.min(index.prefixDirtyFrom, k + 1);
		if (index.lastVisRunIdx === k && k < index.prefixDirtyFrom) {
			index.lastVisRunEnd += addedLen;
		} else if (index.lastVisRunIdx > k) {
			index.lastVisRunIdx = -1;
		}
	} else if (outcome.kind === "insertSingle") {
		const idx = outcome.idx;
		if (index.overlapAuthors.has(itemAuthor)) {
			rebuildByAuthorFromRuns(index, runs);
		} else {
			if (idx < runs.length - 1) {
				shiftIndexEntries(index, idx, 1);
			}
			insertRunIdxIntoByAuthor(index.byAuthor, runs, idx);
		}
		index.lastRunByAuthor.set(itemAuthor, idx);
		index.prefixDirtyFrom = Math.min(index.prefixDirtyFrom, idx + 1);
		if (index.lastVisRunIdx >= idx) {
			index.lastVisRunIdx = -1;
		}
	} else if (outcome.kind === "splitAndInsert") {
		const s = outcome.splitIdx;
		const leftAuthor = runs[s].id[0];
		if (index.overlapAuthors.has(leftAuthor) || index.overlapAuthors.has(itemAuthor)) {
			rebuildByAuthorFromRuns(index, runs);
		} else {
			shiftIndexEntries(index, s + 1, 2);
			const leftList = index.byAuthor.get(leftAuthor);
			if (leftList !== undefined) {
				const leftSeq = runs[s].id[1];
				let lo = 0;
				let hi = leftList.length - 1;
				let posOfS = -1;
				while (lo <= hi) {
					const mid = (lo + hi) >>> 1;
					const curSeq = runs[leftList[mid]].id[1];
					if (curSeq < leftSeq) lo = mid + 1;
					else if (curSeq > leftSeq) hi = mid - 1;
					else {
						posOfS = mid;
						break;
					}
				}
				if (posOfS >= 0) {
					leftList.splice(posOfS + 1, 0, s + 2);
				} else {
					insertRunIdxIntoByAuthor(index.byAuthor, runs, s + 2);
				}
			} else {
				insertRunIdxIntoByAuthor(index.byAuthor, runs, s + 2);
			}
			insertRunIdxIntoByAuthor(index.byAuthor, runs, s + 1);
		}
		index.lastRunByAuthor.set(itemAuthor, s + 1);
		index.prefixDirtyFrom = Math.min(index.prefixDirtyFrom, s + 1);
		if (index.lastVisRunIdx >= s) {
			index.lastVisRunIdx = -1;
		}
	} else {
		rebuildByAuthorFromRuns(index, runs);
		if (outcome.touchedIdx >= 0 && outcome.touchedIdx < runs.length) {
			index.lastRunByAuthor.set(itemAuthor, outcome.touchedIdx);
		}
		index.prefixDirtyFrom = Math.min(index.prefixDirtyFrom, outcome.dirtyFrom + 1);
		index.lastVisRunIdx = -1;
	}
}

/** Apply a delete integration outcome directly onto an exclusively owned `RichTextRuntimeIndex`. */
function applyDeletedIndexMutation(
	index: RichTextRuntimeIndex,
	runs: readonly YataRun[],
	outcome: Exclude<DeleteIntegrationOutcome, Readonly<{ changed: false }>>
): void {
	index.effectiveRuns = runs;
	index.visibleLength -= outcome.deletedChars;
	index.tombstoneCount += outcome.deletedChars;

	if (outcome.kind === "backspaceShift") {
		const idx = outcome.idx;
		index.lastRunByAuthor.set(runs[idx].id[0], idx);
		index.prefixDirtyFrom = Math.min(index.prefixDirtyFrom, idx + 1);
		if (index.lastVisRunIdx === idx && idx < index.prefixDirtyFrom) {
			index.lastVisRunEnd -= outcome.deletedChars;
		} else if (index.lastVisRunIdx > idx) {
			index.lastVisRunIdx = -1;
		}
	} else if (outcome.kind === "inPlaceDelete") {
		const idx = outcome.idx;
		index.prefixDirtyFrom = Math.min(index.prefixDirtyFrom, idx + 1);
		if (index.lastVisRunIdx >= idx) {
			index.lastVisRunIdx = -1;
		}
	} else if (outcome.kind === "authorRangePatch") {
		const { author, oldFrom, oldTo, newCount } = outcome;
		const oldCount = oldTo - oldFrom;
		const delta = newCount - oldCount;
		const list = index.byAuthor.get(author);
		let patched = false;
		if (list !== undefined) {
			// Binary search `list` using `runs[oldFrom].id[1]` (or linear fallback) to locate `oldFrom`.
			const startSeq = runs[oldFrom].id[1];
			let pos = -1;
			let lo = 0;
			let hi = list.length - 1;
			while (lo <= hi) {
				const mid = (lo + hi) >>> 1;
				const v = list[mid];
				if (v === oldFrom) {
					pos = mid;
					break;
				}
				const mappedIdx = v >= oldTo ? v + delta : v;
				const curSeq = mappedIdx >= 0 && mappedIdx < runs.length ? runs[mappedIdx].id[1] : -1;
				if (curSeq < startSeq) lo = mid + 1;
				else hi = mid - 1;
			}
			if (pos < 0) pos = list.indexOf(oldFrom);
			if (pos >= 0 && pos + oldCount <= list.length) {
				let contiguous = true;
				for (let k = 1; k < oldCount; k += 1) {
					if (list[pos + k] !== oldFrom + k) {
						contiguous = false;
						break;
					}
				}
				if (contiguous) {
					shiftIndexEntries(index, oldTo, delta);
					if (newCount === 1) {
						list.splice(pos, oldCount, oldFrom);
					} else if (newCount === 2) {
						list.splice(pos, oldCount, oldFrom, oldFrom + 1);
					} else if (newCount === 3) {
						list.splice(pos, oldCount, oldFrom, oldFrom + 1, oldFrom + 2);
					} else {
						const rep: number[] = new Array(newCount);
						for (let k = 0; k < newCount; k += 1) rep[k] = oldFrom + k;
						list.splice(pos, oldCount, ...rep);
					}
					patched = true;
				}
			}
		}
		if (!patched) {
			rebuildByAuthorFromRuns(index, runs);
		}
		index.lastRunByAuthor.set(author, oldFrom);
		index.prefixDirtyFrom = Math.min(index.prefixDirtyFrom, oldFrom + 1);
		if (index.lastVisRunIdx >= oldFrom) {
			index.lastVisRunIdx = -1;
		}
	} else {
		rebuildByAuthorFromRuns(index, runs);
		index.prefixDirtyFrom = Math.min(index.prefixDirtyFrom, outcome.dirtyFrom + 1);
		index.lastVisRunIdx = -1;
	}
}

/** Transfer exclusive ownership of `prevState`'s cached index to `nextState` after an insert integration (O(1) / incremental). */
function commitInsertedIndexCache(
	prevState: RichTextState,
	nextState: RichTextState,
	prevIndex: RichTextRuntimeIndex,
	outcome: Exclude<InsertIntegrationOutcome, Readonly<{ changed: false }>>,
	itemId: RichTextItemId,
	addedLen: number
): void {
	stateIndexCache.delete(prevState);
	applyInsertedIndexMutation(prevIndex, nextState.runs, outcome, itemId, addedLen);
	stateIndexCache.set(nextState, prevIndex);
}

/** Transfer exclusive ownership of `prevState`'s cached index to `nextState` after a delete integration (O(1) / incremental). */
function commitDeletedIndexCache(
	prevState: RichTextState,
	nextState: RichTextState,
	prevIndex: RichTextRuntimeIndex,
	outcome: Exclude<DeleteIntegrationOutcome, Readonly<{ changed: false }>>
): void {
	stateIndexCache.delete(prevState);
	applyDeletedIndexMutation(prevIndex, nextState.runs, outcome);
	stateIndexCache.set(nextState, prevIndex);
}

/** Apply 1..4 delete targets incrementally on an exclusively owned `index`, avoiding O(R) scans and full rebuilds! */
function applySmallDeleteTargetsIncremental(
	runs: YataRun[],
	targets: readonly RichTextDeleteTarget[],
	index: RichTextRuntimeIndex
): boolean {
	let changed = false;
	for (let t = 0; t < targets.length; t += 1) {
		const [author, startSeq, len] = targets[t];
		if (len <= 0) continue;
		const singleRes = tryIndexedSingleRunDelete(runs, author, startSeq, len, index);
		if (singleRes !== null) {
			if (singleRes.changed) {
				changed = true;
				applyDeletedIndexMutation(index, runs, singleRes);
			}
			continue;
		}
		// Target spans multiple runs of `author`: run exact fallback on this target and patch index.
		const multiRes = integrateDeleteIntoRuns(runs, [targets[t]]);
		if (multiRes.changed) {
			changed = true;
			applyDeletedIndexMutation(index, runs, multiRes);
		}
	}
	return changed;
}

/** Apply one `RichTextOperation` deterministically to a `RichTextState`. */
export function applyRichTextOperation(state: RichTextState, rawOp: RichTextOperation): RichTextState {
	if (rawOp.action === "compactEpoch") {
		return compactRichTextEpoch(state);
	}
	// Automatically rebase displaced ops from earlier epochs deterministically onto the current epoch base.
	if (rawOp.sourceEpoch > state.epoch) {
		throw new TypeError(`rich-text operation sourceEpoch ${rawOp.sourceEpoch} exceeds state epoch ${state.epoch}`);
	}
	const op = rawOp.sourceEpoch < state.epoch ? rebaseDisplacedRichTextOp(state, rawOp) : rawOp;
	if (op === null) return state;

	const opProved = isProvedRichTextOp(op);
	const nextLamport = Math.max(state.maxLamport, op.opId[0]);

	switch (op.action) {
		case "insert": {
			if (!opProved) {
				assertValidUnicodeString(op.text, "insert text", RICHTEXT_LIMITS.maxInsertLength);
			}
			if (op.text.length === 0) return state;
			const itemId = opProved ? op.itemId : freezeItemId(op.itemId);
			if (!opProved && itemId[0].length === 0) throw new TypeError("insert author cannot be empty");
			if (!opProved) assertSafeItemRange(itemId[1], op.text.length);
			const originLeft = opProved ? op.originLeft : freezeItemId(op.originLeft);
			const originRight = opProved ? op.originRight : freezeItemId(op.originRight);
			const prevIndex = getRuntimeIndex(state);
			const runs = materializeRuns(state);
			const outcome = integrateInsertIntoRuns(runs, itemId, originLeft, originRight, op.text, prevIndex);
			if (!outcome.changed) {
				if (nextLamport === state.maxLamport) return state;
				const next = Object.freeze({ ...state, maxLamport: nextLamport });
				stateIndexCache.delete(state);
				stateIndexCache.set(next, prevIndex);
				return next;
			}
			if (runs.length > RICHTEXT_LIMITS.maxRuns) throw new TypeError("rich text maxRuns exceeded");
			// Enforce delivery-order-independent monotone run-char capacity in O(1) via cached `totalRunChars`!
			const totalRunChars = prevIndex.totalRunChars + op.text.length;
			if (totalRunChars > RICHTEXT_LIMITS.maxTotalRunChars) {
				throw new TypeError("rich text maxTotalRunChars exceeded (compact epoch required)");
			}
			const nextState = Object.freeze({
				version: 1 as const,
				epoch: state.epoch,
				base: state.base,
				runs: Object.freeze(runs),
				markOps: state.markOps,
				maxLamport: nextLamport,
			});
			commitInsertedIndexCache(state, nextState, prevIndex, outcome, itemId, op.text.length);
			return nextState;
		}
		case "delete": {
			if (op.targets.length === 0) return state;
			const prevIndex = getRuntimeIndex(state);
			const runs = materializeRuns(state);
			if (op.targets.length >= 2 && op.targets.length <= 4) {
				// Steal ownership before applying 2..4 targets incrementally (deletes can never exceed maxRuns by pigeonhole!).
				stateIndexCache.delete(state);
				const changed = applySmallDeleteTargetsIncremental(runs, op.targets, prevIndex);
				if (!changed) {
					if (nextLamport === state.maxLamport) {
						stateIndexCache.set(state, prevIndex);
						return state;
					}
					const next = Object.freeze({ ...state, maxLamport: nextLamport });
					stateIndexCache.set(next, prevIndex);
					return next;
				}
				if (runs.length > RICHTEXT_LIMITS.maxRuns) throw new TypeError("rich text maxRuns exceeded");
				const frozenRuns = Object.freeze(runs);
				prevIndex.effectiveRuns = frozenRuns;
				const nextState = Object.freeze({
					version: 1 as const,
					epoch: state.epoch,
					base: state.base,
					runs: frozenRuns,
					markOps: state.markOps,
					maxLamport: nextLamport,
				});
				stateIndexCache.set(nextState, prevIndex);
				return nextState;
			}
			const outcome = integrateDeleteIntoRuns(runs, op.targets, prevIndex);
			if (!outcome.changed) {
				if (nextLamport === state.maxLamport) return state;
				const next = Object.freeze({ ...state, maxLamport: nextLamport });
				stateIndexCache.delete(state);
				stateIndexCache.set(next, prevIndex);
				return next;
			}
			if (runs.length > RICHTEXT_LIMITS.maxRuns) throw new TypeError("rich text maxRuns exceeded");
			const nextState = Object.freeze({
				version: 1 as const,
				epoch: state.epoch,
				base: state.base,
				runs: Object.freeze(runs),
				markOps: state.markOps,
				maxLamport: nextLamport,
			});
			commitDeletedIndexCache(state, nextState, prevIndex, outcome);
			return nextState;
		}
		case "addMark":
		case "removeMark": {
			if (!opProved && !MARK_TYPE_SET.has(op.markType)) {
				throw new TypeError(`unsupported markType: ${String(op.markType)}`);
			}
			const attrs = opProved ? op.attrs : normalizeAttrs(op.markType, op.attrs, op.action === "addMark");
			const markOp: PeritextMarkOp = Object.freeze({
				opId: opProved ? op.opId : freezeOpId(op.opId),
				kind: op.action,
				markType: op.markType,
				start: opProved ? op.start : freezeAnchor(op.start),
				end: opProved ? op.end : freezeAnchor(op.end),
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
			// Runs are 100% unchanged on mark ops: transfer existing runtime index cache in O(1)!
			const prevIndex = stateIndexCache.get(state);
			if (prevIndex !== undefined) {
				stateIndexCache.delete(state);
				stateIndexCache.set(nextState, prevIndex);
			}
			return nextState;
		}
		case "replaceRange": {
			const prevIndex = getRuntimeIndex(state);
			let insItemId: RichTextItemId | undefined;
			let insOriginLeft: RichTextItemId | null = null;
			let insOriginRight: RichTextItemId | null = null;
			let insText = "";
			if (op.insert !== undefined && op.insert.text.length > 0) {
				if (!opProved) {
					assertValidUnicodeString(op.insert.text, "replaceRange insert text", RICHTEXT_LIMITS.maxInsertLength);
				}
				insItemId = opProved ? op.insert.itemId : freezeItemId(op.insert.itemId);
				if (!opProved && insItemId[0].length === 0) throw new TypeError("insert author cannot be empty");
				if (!opProved) assertSafeItemRange(insItemId[1], op.insert.text.length);
				insOriginLeft = opProved ? op.insert.originLeft : freezeItemId(op.insert.originLeft);
				insOriginRight = opProved ? op.insert.originRight : freezeItemId(op.insert.originRight);
				insText = op.insert.text;
			}
			// Pre-check totalRunChars before stealing `state`'s index so failed ops never mutate cached state!
			const isExistingInsert =
				insItemId !== undefined &&
				insItemId[1] < (prevIndex.authorMaxSeq.get(insItemId[0]) ?? 0) &&
				hasOverlappingRunIndexed(prevIndex, insItemId[0], insItemId[1], insText.length);
			const expectedAddedLen = insItemId !== undefined && !isExistingInsert ? insText.length : 0;
			if (prevIndex.totalRunChars + expectedAddedLen > RICHTEXT_LIMITS.maxTotalRunChars) {
				throw new TypeError("rich text maxTotalRunChars exceeded (compact epoch required)");
			}
			const runs = materializeRuns(state);
			stateIndexCache.delete(state);
			let changed = false;
			if (op.deleteTargets.length > 0) {
				if (op.deleteTargets.length <= 4) {
					changed = applySmallDeleteTargetsIncremental(runs, op.deleteTargets, prevIndex);
				} else {
					const delOutcome = integrateDeleteIntoRuns(runs, op.deleteTargets, prevIndex);
					if (delOutcome.changed) {
						changed = true;
						applyDeletedIndexMutation(prevIndex, runs, delOutcome);
					}
				}
			}
			if (insItemId !== undefined) {
				const insOutcome = integrateInsertIntoRuns(runs, insItemId, insOriginLeft, insOriginRight, insText, prevIndex);
				if (insOutcome.changed) {
					changed = true;
					applyInsertedIndexMutation(prevIndex, runs, insOutcome, insItemId, insText.length);
				}
			}
			if (!changed) {
				if (nextLamport === state.maxLamport) {
					stateIndexCache.set(state, prevIndex);
					return state;
				}
				const next = Object.freeze({ ...state, maxLamport: nextLamport });
				stateIndexCache.set(next, prevIndex);
				return next;
			}
			if (runs.length > RICHTEXT_LIMITS.maxRuns) throw new TypeError("rich text maxRuns exceeded");
			const frozenRuns = Object.freeze(runs);
			prevIndex.effectiveRuns = frozenRuns;
			const nextState = Object.freeze({
				version: 1 as const,
				epoch: state.epoch,
				base: state.base,
				runs: frozenRuns,
				markOps: state.markOps,
				maxLamport: nextLamport,
			});
			stateIndexCache.set(nextState, prevIndex);
			return nextState;
		}
	}
}

// ============================================================================
// LOCAL OPERATION BUILDERS (visible offsets -> YATA/Peritext ops)
// ============================================================================

function assertSafeItemRange(seq: number, len: number): void {
	if (!Number.isSafeInteger(seq) || seq < 0 || seq > Number.MAX_SAFE_INTEGER - len) {
		throw new TypeError("rich-text item sequence range exceeds MAX_SAFE_INTEGER");
	}
}

function assertSafeDerivedItemId(id: RichTextItemId | null): void {
	if (id === null) return;
	if (!Number.isSafeInteger(id[1]) || id[1] < 0) {
		throw new TypeError("invalid derived rich-text itemId seq");
	}
}

function assertSafeDerivedAnchor(anchor: PeritextAnchor): void {
	if (anchor.itemId !== null) assertSafeDerivedItemId(anchor.itemId);
}
function normalizeNonNegSeq(seq: number): number {
	if (!Number.isSafeInteger(seq) || seq < 0) throw new TypeError("invalid rich-text seq");
	return Object.is(seq, -0) ? 0 : seq;
}

export function buildInsertOp(
	state: RichTextState,
	author: string,
	seq: number,
	offset: number,
	text: string
): RichTextInsertOperation {
	assertValidAuthor(author, false, false);
	const safeSeq = normalizeNonNegSeq(seq);
	const safeOffset = assertSafeIntegerOffset(offset, "insert offset");
	assertValidUnicodeString(text, "insert text", RICHTEXT_LIMITS.maxInsertLength);
	assertSafeItemRange(safeSeq, text.length);
	const { clamped, originLeft, originRight } = getAlignedInsertContextAtOffset(state, safeOffset);
	assertSafeDerivedItemId(originLeft);
	assertSafeDerivedItemId(originRight);
	const lamport = nextSafeRichTextLamport(state);
	return markProvedRichTextOp(
		Object.freeze({
			action: "insert" as const,
			opId: Object.freeze([lamport, author, safeSeq] as const),
			itemId: Object.freeze([author, safeSeq] as const),
			originLeft,
			originRight,
			text,
			sourceEpoch: state.epoch,
			fallbackOffset: clamped,
		})
	);
}

export function buildDeleteOp(
	state: RichTextState,
	author: string,
	seq: number,
	start: number,
	end: number
): RichTextDeleteOperation {
	assertValidAuthor(author, false, false);
	const safeSeq = normalizeNonNegSeq(seq);
	const safeStart = assertSafeIntegerOffset(start, "delete start");
	const safeEnd = assertSafeIntegerOffset(end, "delete end");
	const from = alignVisibleOffset(state, safeStart);
	const to = safeEnd <= safeStart ? from : alignVisibleRangeEnd(state, from, safeEnd);
	const targets = getDeleteTargetsForRange(state, from, to);
	const lamport = nextSafeRichTextLamport(state);
	return markProvedRichTextOp(
		Object.freeze({
			action: "delete" as const,
			opId: Object.freeze([lamport, author, safeSeq] as const),
			targets,
			sourceEpoch: state.epoch,
			fallbackStart: from,
			fallbackEnd: to,
		})
	);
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
	const safeSeq = normalizeNonNegSeq(seq);
	const safeStart = assertSafeIntegerOffset(start, "addMark start");
	const safeEnd = assertSafeIntegerOffset(end, "addMark end");
	if (!MARK_TYPE_SET.has(markType)) throw new TypeError(`unsupported markType: ${String(markType)}`);
	if (expand !== undefined && (typeof expand !== "string" || !EXPAND_POLICY_SET.has(expand))) {
		throw new TypeError("invalid Peritext expand policy");
	}
	const from = alignVisibleOffset(state, safeStart);
	const to = safeEnd <= safeStart ? from : alignVisibleRangeEnd(state, from, safeEnd);
	const effectiveExpand = expand ?? PERITEXT_DEFAULT_EXPAND[markType];
	const anchors = getPeritextAnchorsForRange(state, from, to, effectiveExpand);
	assertSafeDerivedAnchor(anchors.start);
	assertSafeDerivedAnchor(anchors.end);
	const coveredTargets = from < to ? getDeleteTargetsForRange(state, from, to) : undefined;
	const normalizedAttrs = normalizeAttrs(markType, attrs, true);
	const lamport = nextSafeRichTextLamport(state);
	return markProvedRichTextOp(
		Object.freeze({
			action: "addMark" as const,
			opId: Object.freeze([lamport, author, safeSeq] as const),
			markType,
			start: anchors.start,
			end: anchors.end,
			...(normalizedAttrs !== undefined ? { attrs: normalizedAttrs } : {}),
			expand: effectiveExpand,
			sourceEpoch: state.epoch,
			fallbackStart: from,
			fallbackEnd: to,
			...(coveredTargets !== undefined && coveredTargets.length > 0 ? { coveredTargets } : {}),
		})
	);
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
	const safeSeq = normalizeNonNegSeq(seq);
	const safeStart = assertSafeIntegerOffset(start, "removeMark start");
	const safeEnd = assertSafeIntegerOffset(end, "removeMark end");
	if (!MARK_TYPE_SET.has(markType)) throw new TypeError(`unsupported markType: ${String(markType)}`);
	const visLen = getRichTextVisibleLength(state);
	const from = alignVisibleOffset(state, safeStart);
	const to = safeEnd <= safeStart ? from : alignVisibleRangeEnd(state, from, safeEnd);
	const anchors = getPeritextAnchorsForRange(state, from, to, "none");
	assertSafeDerivedAnchor(anchors.start);
	assertSafeDerivedAnchor(anchors.end);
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
	const lamport = nextSafeRichTextLamport(state);
	return markProvedRichTextOp(
		Object.freeze({
			action: "removeMark" as const,
			opId: Object.freeze([lamport, author, safeSeq] as const),
			markType,
			start: startAnchor,
			end: endAnchor,
			...(normalizedAttrs !== undefined ? { attrs: normalizedAttrs } : {}),
			sourceEpoch: state.epoch,
			fallbackStart: from,
			fallbackEnd: to,
			...(coveredTargets !== undefined && coveredTargets.length > 0 ? { coveredTargets } : {}),
			...(observedBoundaryDeletes !== undefined ? { observedBoundaryDeletes } : {}),
		})
	);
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
	const safeSeq = normalizeNonNegSeq(seq);
	const safeStart = assertSafeIntegerOffset(start, "replaceRange start");
	const safeEnd = assertSafeIntegerOffset(end, "replaceRange end");
	assertValidUnicodeString(insertText, "replaceRange insert text", RICHTEXT_LIMITS.maxInsertLength);
	assertSafeItemRange(safeSeq, insertText.length);
	const from = alignVisibleOffset(state, safeStart);
	const to = safeEnd <= safeStart ? from : alignVisibleRangeEnd(state, from, safeEnd);
	const deleteTargets = getDeleteTargetsForRange(state, from, to);
	const lamport = nextSafeRichTextLamport(state);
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
		assertSafeDerivedItemId(originLeft);
		assertSafeDerivedItemId(originRight);
		insertSpec = Object.freeze({
			itemId: Object.freeze([author, safeSeq] as const),
			originLeft,
			originRight,
			text: insertText,
		});
	}
	return markProvedRichTextOp(
		Object.freeze({
			action: "replaceRange" as const,
			opId: Object.freeze([lamport, author, safeSeq] as const),
			deleteTargets,
			...(insertSpec !== undefined ? { insert: insertSpec } : {}),
			sourceEpoch: state.epoch,
			fallbackStart: from,
			fallbackEnd: to,
		})
	);
}
