import {
	assertDurableIssueScope,
	copyDurableIssueScope,
	DurableIssuanceInvalidArgumentError,
	isValidDurableAuthorSequence,
} from "./contract.js";
import type {
	DurableIssuancePublishState,
	DurableIssuanceStore,
	DurableIssueCommit,
	DurableIssueScope,
	DurableLineage,
	DurableSignedEnvelope,
} from "./types.js";

export * from "./restored-lineage.js";

/** Reviewed sequence-block bounds (Owner #35, G21). */
export const SEQUENCE_BLOCK_DEFAULT_SIZE = 64 as const;
export const SEQUENCE_BLOCK_MAX_SIZE = 64 as const;
export const SEQUENCE_BLOCK_MIN_SIZE = 1 as const;
export const SEQUENCE_BLOCK_MAX_UNSAVED_ROWS = 16 as const;
export const SEQUENCE_BLOCK_DEFAULT_MAX_ROW_BYTES = 8_192 as const;
export const SEQUENCE_BLOCK_MIN_MAX_ROW_BYTES = 256 as const;
export const SEQUENCE_BLOCK_MAX_ROW_BYTES = 16_384 as const;
/** Per-row envelope overhead (digest 32 + signature 64 + canonical/outbox framing) charged under G22. */
export const SEQUENCE_BLOCK_ROW_OVERHEAD_BYTES = 256 as const;
/** Widest single `$drp.author-gap.v1` issued+outbox row charged under G22. */
export const SEQUENCE_BLOCK_GAP_ROW_CHARGE_BYTES = 1_024 as const;

export interface DurableIssuanceGapRange {
	readonly from: number;
	readonly gapSequence: number;
	readonly to: number;
}

export interface DurableIssuanceActiveBlockReservation {
	readonly cursor: number;
	readonly from: number;
	readonly maxRowBytes: number;
	readonly reservedBytes: number;
	readonly to: number;
}

export interface DurableIssuanceSequenceBlockState {
	readonly abandonedRanges: readonly DurableIssuanceGapRange[];
	readonly activeReservation: DurableIssuanceActiveBlockReservation | null;
	readonly formatVersion: number;
	readonly issuedThrough: number;
	readonly lineage: DurableLineage;
	readonly owedRange: Readonly<{ readonly from: number; readonly to: number }> | null;
	readonly scope: DurableIssueScope;
	/** True when the open reservation was created exclusively for strict save-before-send issuance. */
	readonly strictOnly?: boolean;
}

export interface DurableIssuanceReserveBlockInput {
	readonly blockSize?: number;
	readonly maxRowBytes?: number;
	readonly scope: DurableIssueScope;
	/** Marks the reservation as strict save-before-send only (never publishes before durable commit). */
	readonly strictOnly?: boolean;
}

export interface DurableIssuanceReservedBlock {
	readonly from: number;
	readonly issuedThrough: number;
	readonly maxRowBytes: number;
	readonly reservedBytes: number;
	readonly scope: DurableIssueScope;
	readonly to: number;
}

type BuildAndSignCommit = (authorSequence: number) => Promise<DurableIssueCommit> | DurableIssueCommit;

export interface DurableIssuanceSignFromBlockInput {
	readonly buildAndSign: BuildAndSignCommit;
	readonly scope: DurableIssueScope;
}

export interface DurableIssuanceFlushIssuedInput {
	readonly commits?: readonly DurableIssueCommit[];
	readonly publishState?: DurableIssuancePublishState;
	readonly scope: DurableIssueScope;
}

type BuildAndSignGapCommit = (input: {
	readonly authorSequence: number;
	readonly from: number;
	readonly to: number;
}) => Promise<DurableIssueCommit> | DurableIssueCommit;

export interface DurableIssuanceGapAndReserveInput {
	readonly buildAndSignGap: BuildAndSignGapCommit;
	readonly maxRowBytes?: number;
	readonly nextBlockSize?: number;
	readonly scope: DurableIssueScope;
	/** Marks the next reserved block (if any) as strict save-before-send only. */
	readonly strictOnly?: boolean;
}

export interface DurableIssuanceGapAndReserveResult {
	readonly gapCommit: DurableIssueCommit;
	readonly gapRange: DurableIssuanceGapRange;
	readonly reservedBlock: DurableIssuanceReservedBlock | null;
}

export interface DurableIssuanceAdoptIssuedInput {
	readonly authorPublicKey: Uint8Array;
	readonly authorSequence: number;
	readonly envelope: DurableSignedEnvelope;
	readonly expectedAnchor: string;
	readonly scope: DurableIssueScope;
}

export interface DurableIssuanceAdoptIssuedResult {
	readonly adopted: boolean;
	readonly alreadyPresent: boolean;
	readonly commit: DurableIssueCommit;
}

export interface DurableIssuanceSequenceBlockCapability {
	adoptIssued(input: DurableIssuanceAdoptIssuedInput): Promise<DurableIssuanceAdoptIssuedResult>;
	flushIssued(input: DurableIssuanceFlushIssuedInput): Promise<readonly DurableIssueCommit[]>;
	inspectSequenceBlockState(scope: DurableIssueScope): Promise<DurableIssuanceSequenceBlockState>;
	issueGapAndReserve(input: DurableIssuanceGapAndReserveInput): Promise<DurableIssuanceGapAndReserveResult>;
	reserveBlock(input: DurableIssuanceReserveBlockInput): Promise<DurableIssuanceReservedBlock>;
	signFromBlock(input: DurableIssuanceSignFromBlockInput): Promise<DurableIssueCommit>;
}

const sequenceBlockBindings = new WeakMap<DurableIssuanceStore, DurableIssuanceSequenceBlockCapability>();

/**
 * Binds one backend-owned sequence-block capability to its exact durable issuance facade.
 * @param store - Exact facade returned by the backend factory.
 * @param capability - Private sequence-block capability for that store.
 * @returns True if bound, false if already bound.
 */
export function bindDurableIssuanceSequenceBlocks(
	store: DurableIssuanceStore,
	capability: DurableIssuanceSequenceBlockCapability
): boolean {
	if (sequenceBlockBindings.has(store)) return false;
	sequenceBlockBindings.set(store, capability);
	return true;
}

/**
 * Resolves the sequence-block capability bound to an exact durable issuance store facade.
 * @param store - Candidate issuance store facade.
 * @returns The bound capability, or undefined if the backend does not support sequence blocks.
 */
export function durableIssuanceSequenceBlocksForStore(
	store: DurableIssuanceStore
): DurableIssuanceSequenceBlockCapability | undefined {
	return sequenceBlockBindings.get(store);
}

/**
 * Computes the exact G22 pre-charge in bytes for a block of `remainingCount` rows at `maxRowBytes`
 * plus 1 gap record when `includeGap` is true.
 * @param remainingCount - Number of un-flushed slots in the block.
 * @param maxRowBytes - Widest preimage byte width permitted for rows in this block.
 * @param includeGap - Whether to include 1 gap record charge (true whenever an open tail exists).
 * @returns Total reserved byte charge.
 */
export function sequenceBlockCapacityChargeBytes(
	remainingCount: number,
	maxRowBytes: number,
	includeGap: boolean
): number {
	if (
		!Number.isSafeInteger(remainingCount) ||
		remainingCount < 0 ||
		!Number.isSafeInteger(maxRowBytes) ||
		maxRowBytes < SEQUENCE_BLOCK_MIN_MAX_ROW_BYTES ||
		maxRowBytes > SEQUENCE_BLOCK_MAX_ROW_BYTES
	) {
		throw new DurableIssuanceInvalidArgumentError("sequence block capacity charge parameters are invalid");
	}
	return (
		remainingCount * (maxRowBytes + SEQUENCE_BLOCK_ROW_OVERHEAD_BYTES) +
		(includeGap ? SEQUENCE_BLOCK_GAP_ROW_CHARGE_BYTES : 0)
	);
}

/**
 * Validates and detaches a `reserveBlock` input record.
 * @param input - Untrusted caller input.
 * @returns Detached validated scope, blockSize, and maxRowBytes.
 */
export function captureReserveBlockInput(input: unknown): Readonly<{
	readonly blockSize: number;
	readonly maxRowBytes: number;
	readonly scope: DurableIssueScope;
	readonly strictOnly: boolean;
}> {
	if (typeof input !== "object" || input === null || Array.isArray(input)) {
		throw new DurableIssuanceInvalidArgumentError("reserveBlock input must be a plain record");
	}
	const proto = Object.getPrototypeOf(input);
	if (proto !== Object.prototype && proto !== null) {
		throw new DurableIssuanceInvalidArgumentError("reserveBlock input must be a plain record");
	}
	const keys = Reflect.ownKeys(input);
	if (
		!keys.includes("scope") ||
		keys.some((k) => k !== "scope" && k !== "blockSize" && k !== "maxRowBytes" && k !== "strictOnly")
	) {
		throw new DurableIssuanceInvalidArgumentError("reserveBlock input has invalid keys");
	}
	const record = input as Record<string, unknown>;
	assertDurableIssueScope(record.scope);
	const blockSize = record.blockSize === undefined ? SEQUENCE_BLOCK_DEFAULT_SIZE : record.blockSize;
	if (
		typeof blockSize !== "number" ||
		!Number.isSafeInteger(blockSize) ||
		blockSize < SEQUENCE_BLOCK_MIN_SIZE ||
		blockSize > SEQUENCE_BLOCK_MAX_SIZE
	) {
		throw new DurableIssuanceInvalidArgumentError(
			`blockSize must be a safe integer in [${SEQUENCE_BLOCK_MIN_SIZE}, ${SEQUENCE_BLOCK_MAX_SIZE}]`
		);
	}
	const maxRowBytes = record.maxRowBytes === undefined ? SEQUENCE_BLOCK_DEFAULT_MAX_ROW_BYTES : record.maxRowBytes;
	if (
		typeof maxRowBytes !== "number" ||
		!Number.isSafeInteger(maxRowBytes) ||
		maxRowBytes < SEQUENCE_BLOCK_MIN_MAX_ROW_BYTES ||
		maxRowBytes > SEQUENCE_BLOCK_MAX_ROW_BYTES
	) {
		throw new DurableIssuanceInvalidArgumentError(
			`maxRowBytes must be a safe integer in [${SEQUENCE_BLOCK_MIN_MAX_ROW_BYTES}, ${SEQUENCE_BLOCK_MAX_ROW_BYTES}]`
		);
	}
	const strictOnly = record.strictOnly === undefined ? false : record.strictOnly;
	if (typeof strictOnly !== "boolean") {
		throw new DurableIssuanceInvalidArgumentError("strictOnly must be a boolean");
	}
	return Object.freeze({
		blockSize,
		maxRowBytes,
		scope: Object.freeze(copyDurableIssueScope(record.scope)),
		strictOnly,
	});
}

/**
 * Checks whether `authorSequence` lies inside any sorted/disjoint abandoned gap range `[from, to)`.
 * Uses O(log R) binary search over sorted ranges with an O(1) tail/small-array fast path.
 * @param ranges - Durable gap ranges for the scope (sorted ascending by `from`, disjoint).
 * @param authorSequence - Candidate author sequence ordinal.
 * @returns The covering range, or undefined.
 */
export function findCoveringGapRange(
	ranges: readonly DurableIssuanceGapRange[],
	authorSequence: number
): DurableIssuanceGapRange | undefined {
	if (!isValidDurableAuthorSequence(authorSequence)) return undefined;
	const length = ranges.length;
	if (length === 0) return undefined;
	if (length <= 4) {
		for (let i = 0; i < length; i += 1) {
			const range = ranges[i] as DurableIssuanceGapRange;
			if (authorSequence >= range.from && authorSequence < range.to) return range;
		}
		return undefined;
	}
	const last = ranges[length - 1] as DurableIssuanceGapRange;
	if (authorSequence >= last.from) {
		return authorSequence < last.to ? last : undefined;
	}
	let lo = 0;
	let hi = length - 2;
	while (lo <= hi) {
		const mid = (lo + hi) >>> 1;
		const range = ranges[mid] as DurableIssuanceGapRange;
		if (authorSequence < range.from) {
			hi = mid - 1;
		} else if (authorSequence >= range.to) {
			lo = mid + 1;
		} else {
			return range;
		}
	}
	return undefined;
}

/** Inclusive run-coalesced sequence range `[startSeq, endSeq]` (both endpoints inclusive). */
export interface CoalescedSequenceRange {
	readonly endSeq: number;
	readonly startSeq: number;
}

function assertValidInclusiveRange(startSeq: number, endSeq: number): void {
	if (!isValidDurableAuthorSequence(startSeq) || !isValidDurableAuthorSequence(endSeq) || startSeq > endSeq) {
		throw new DurableIssuanceInvalidArgumentError(
			"sequence gap range bounds must be valid author sequences with startSeq <= endSeq"
		);
	}
}

/**
 * Pure run-coalescing helper: sorts and merges overlapping or adjacent inclusive `[startSeq, endSeq]`
 * ranges into minimal disjoint ascending runs.
 * @param ranges - Candidate inclusive ranges.
 * @returns Frozen minimal sorted disjoint coalesced ranges.
 */
export function coalesceSequenceRanges(ranges: readonly CoalescedSequenceRange[]): readonly CoalescedSequenceRange[] {
	if (ranges.length === 0) return Object.freeze([]);
	const sorted: CoalescedSequenceRange[] = [];
	for (let i = 0; i < ranges.length; i += 1) {
		const range = ranges[i] as CoalescedSequenceRange;
		assertValidInclusiveRange(range.startSeq, range.endSeq);
		sorted.push({ startSeq: range.startSeq, endSeq: range.endSeq });
	}
	sorted.sort((left, right) => left.startSeq - right.startSeq || left.endSeq - right.endSeq);
	const merged: CoalescedSequenceRange[] = [];
	let curStart = (sorted[0] as CoalescedSequenceRange).startSeq;
	let curEnd = (sorted[0] as CoalescedSequenceRange).endSeq;
	for (let i = 1; i < sorted.length; i += 1) {
		const next = sorted[i] as CoalescedSequenceRange;
		if (next.startSeq <= curEnd + 1) {
			if (next.endSeq > curEnd) curEnd = next.endSeq;
		} else {
			merged.push(Object.freeze({ startSeq: curStart, endSeq: curEnd }));
			curStart = next.startSeq;
			curEnd = next.endSeq;
		}
	}
	merged.push(Object.freeze({ startSeq: curStart, endSeq: curEnd }));
	return Object.freeze(merged);
}

/**
 * Packed flat-slab run-coalesced sequence gap/range set (`StructStore` pattern).
 * Stores sorted, disjoint, maximally coalesced inclusive `[startSeq, endSeq]` runs in a single
 * contiguous `Float64Array` (`[start0, end0, start1, end1, ...]`), providing lossless 53-bit
 * safe-integer precision, zero per-sequence heap allocations, O(1) tail append/pop coalescing,
 * and O(log R) binary-search membership and range queries.
 */
export class PackedSequenceGapRanges {
	#data: Float64Array;
	#runCount = 0;
	#totalSequences = 0;

	/**
	 * Creates a new packed run-coalesced range set.
	 * @param initialRunCapacity - Initial number of `[startSeq, endSeq]` run slots (default 8).
	 */
	constructor(initialRunCapacity = 8) {
		if (!Number.isSafeInteger(initialRunCapacity) || initialRunCapacity < 1) {
			throw new DurableIssuanceInvalidArgumentError("initialRunCapacity must be a positive safe integer");
		}
		this.#data = new Float64Array(initialRunCapacity * 2);
	}

	/** Number of coalesced disjoint runs currently stored. */
	get runCount(): number {
		return this.#runCount;
	}

	/** Total number of individual sequence ordinals covered across all coalesced runs. */
	get size(): number {
		return this.#totalSequences;
	}

	/** Backing typed-array footprint in bytes. */
	get byteLength(): number {
		return this.#data.byteLength;
	}

	#ensureCapacity(neededRuns: number): void {
		const currentCapacity = this.#data.length >>> 1;
		if (neededRuns <= currentCapacity) return;
		const nextCapacity = Math.max(neededRuns, currentCapacity * 2);
		const next = new Float64Array(nextCapacity * 2);
		next.set(this.#data.subarray(0, this.#runCount * 2), 0);
		this.#data = next;
	}

	/**
	 * Inserts one author sequence ordinal with O(1) tail coalescing or O(log R) sorted merge.
	 * @param authorSequence - Valid positive safe-integer sequence ordinal.
	 * @returns True if the sequence was newly added, false if already covered.
	 */
	addSequence(authorSequence: number): boolean {
		const before = this.#totalSequences;
		this.addRange(authorSequence, authorSequence);
		return this.#totalSequences !== before;
	}

	/**
	 * Inserts a half-open gap `[from, to)` matching `DurableIssuanceGapRange` semantics.
	 * @param from - Inclusive start sequence.
	 * @param to - Exclusive end sequence (`to > from`).
	 * @returns Number of newly covered sequences.
	 */
	addHalfOpenGap(from: number, to: number): number {
		if (!isValidDurableAuthorSequence(from) || !isValidDurableAuthorSequence(to) || from >= to) {
			throw new DurableIssuanceInvalidArgumentError("half-open gap [from, to) must satisfy 1 <= from < to");
		}
		const before = this.#totalSequences;
		this.addRange(from, to - 1);
		return this.#totalSequences - before;
	}

	/**
	 * Inserts an inclusive range `[startSeq, endSeq]`, coalescing any overlapping or immediately
	 * adjacent runs (`end + 1 === nextStart`).
	 * @param startSeq - Inclusive lower bound.
	 * @param endSeq - Inclusive upper bound (`startSeq <= endSeq`).
	 * @returns Number of newly covered sequences.
	 */
	addRange(startSeq: number, endSeq: number): number {
		assertValidInclusiveRange(startSeq, endSeq);
		const before = this.#totalSequences;
		const runs = this.#runCount;
		if (runs === 0) {
			this.#ensureCapacity(1);
			this.#data[0] = startSeq;
			this.#data[1] = endSeq;
			this.#runCount = 1;
			this.#totalSequences = endSeq - startSeq + 1;
			return this.#totalSequences;
		}
		// O(1) tail fast path (dominant case for monotone writers / sequential gap recording).
		const lastIdx = (runs - 1) * 2;
		const lastStart = this.#data[lastIdx] as number;
		const lastEnd = this.#data[lastIdx + 1] as number;
		if (startSeq > lastEnd + 1) {
			this.#ensureCapacity(runs + 1);
			this.#data[runs * 2] = startSeq;
			this.#data[runs * 2 + 1] = endSeq;
			this.#runCount = runs + 1;
			this.#totalSequences += endSeq - startSeq + 1;
			return this.#totalSequences - before;
		}
		if (startSeq >= lastStart) {
			if (endSeq > lastEnd) {
				this.#data[lastIdx + 1] = endSeq;
				this.#totalSequences += endSeq - lastEnd;
			}
			return this.#totalSequences - before;
		}

		// Binary search for the first run whose `end + 1 >= startSeq`.
		let lo = 0;
		let hi = runs;
		while (lo < hi) {
			const mid = (lo + hi) >>> 1;
			if ((this.#data[mid * 2 + 1] as number) + 1 < startSeq) lo = mid + 1;
			else hi = mid;
		}
		const mergeStartIdx = lo;
		let mergeEndIdx = mergeStartIdx;
		let mergedStart = startSeq;
		let mergedEnd = endSeq;
		let removedCoverage = 0;
		while (mergeEndIdx < runs) {
			const rStart = this.#data[mergeEndIdx * 2] as number;
			const rEnd = this.#data[mergeEndIdx * 2 + 1] as number;
			if (rStart > mergedEnd + 1) break;
			if (rStart < mergedStart) mergedStart = rStart;
			if (rEnd > mergedEnd) mergedEnd = rEnd;
			removedCoverage += rEnd - rStart + 1;
			mergeEndIdx += 1;
		}
		const replacedCount = mergeEndIdx - mergeStartIdx;
		const newRunCount = runs - replacedCount + 1;
		if (replacedCount === 0) {
			this.#ensureCapacity(newRunCount);
			// Shift tail right by 1 run (2 f64 elements).
			this.#data.copyWithin((mergeStartIdx + 1) * 2, mergeStartIdx * 2, runs * 2);
		} else if (replacedCount > 1) {
			// Compact tail left by (replacedCount - 1) runs.
			this.#data.copyWithin((mergeStartIdx + 1) * 2, mergeEndIdx * 2, runs * 2);
		}
		this.#data[mergeStartIdx * 2] = mergedStart;
		this.#data[mergeStartIdx * 2 + 1] = mergedEnd;
		this.#runCount = newRunCount;
		this.#totalSequences += mergedEnd - mergedStart + 1 - removedCoverage;
		return this.#totalSequences - before;
	}

	/**
	 * Removes one author sequence ordinal (splitting its enclosing run if strictly interior, or O(1)
	 * pop if equal to the tail endpoint).
	 * @param authorSequence - Sequence ordinal to remove.
	 * @returns True if the sequence was present and removed.
	 */
	removeSequence(authorSequence: number): boolean {
		const before = this.#totalSequences;
		this.removeRange(authorSequence, authorSequence);
		return this.#totalSequences !== before;
	}

	/**
	 * Removes all sequences in the inclusive range `[startSeq, endSeq]`, trimming, deleting, or
	 * splitting overlapping runs while keeping the packed array sorted and disjoint.
	 * @param startSeq - Inclusive lower bound.
	 * @param endSeq - Inclusive upper bound (`startSeq <= endSeq`).
	 * @returns Number of sequences actually removed.
	 */
	removeRange(startSeq: number, endSeq: number): number {
		assertValidInclusiveRange(startSeq, endSeq);
		const runs = this.#runCount;
		if (runs === 0) return 0;
		const before = this.#totalSequences;
		// O(1) tail pop fast path.
		const lastIdx = (runs - 1) * 2;
		const lastStart = this.#data[lastIdx] as number;
		const lastEnd = this.#data[lastIdx + 1] as number;
		if (startSeq > lastEnd) return 0;
		if (startSeq >= lastStart && endSeq >= lastEnd) {
			if (startSeq === lastStart) {
				this.#runCount = runs - 1;
				this.#totalSequences -= lastEnd - lastStart + 1;
			} else {
				this.#data[lastIdx + 1] = startSeq - 1;
				this.#totalSequences -= lastEnd - startSeq + 1;
			}
			return before - this.#totalSequences;
		}

		// Binary search for the first run whose `end >= startSeq`.
		let lo = 0;
		let hi = runs;
		while (lo < hi) {
			const mid = (lo + hi) >>> 1;
			if ((this.#data[mid * 2 + 1] as number) < startSeq) lo = mid + 1;
			else hi = mid;
		}
		if (lo >= runs) return 0;

		const firstStart = this.#data[lo * 2] as number;
		const firstEnd = this.#data[lo * 2 + 1] as number;
		if (firstStart > endSeq) return 0;

		// Single-run interior split: `[firstStart, startSeq - 1]` and `[endSeq + 1, firstEnd]`.
		if (firstStart < startSeq && firstEnd > endSeq) {
			this.#ensureCapacity(runs + 1);
			this.#data.copyWithin((lo + 2) * 2, (lo + 1) * 2, runs * 2);
			this.#data[lo * 2 + 1] = startSeq - 1;
			this.#data[(lo + 1) * 2] = endSeq + 1;
			this.#data[(lo + 1) * 2 + 1] = firstEnd;
			this.#runCount = runs + 1;
			this.#totalSequences -= endSeq - startSeq + 1;
			return before - this.#totalSequences;
		}

		let idx = lo;
		let deleteStart = lo;
		let removed = 0;
		if (firstStart < startSeq) {
			// Trim right tail of `lo`, keep `lo`.
			removed += firstEnd - startSeq + 1;
			this.#data[lo * 2 + 1] = startSeq - 1;
			idx += 1;
			deleteStart = idx;
		}
		while (idx < runs) {
			const rStart = this.#data[idx * 2] as number;
			const rEnd = this.#data[idx * 2 + 1] as number;
			if (rStart > endSeq) break;
			if (rEnd > endSeq) {
				// Trim left head of `idx`, keep `idx`.
				removed += endSeq - rStart + 1;
				this.#data[idx * 2] = endSeq + 1;
				break;
			}
			// Entirely covered run: mark for deletion.
			removed += rEnd - rStart + 1;
			idx += 1;
		}
		const deletedRuns = idx - deleteStart;
		if (deletedRuns > 0) {
			this.#data.copyWithin(deleteStart * 2, idx * 2, runs * 2);
			this.#runCount = runs - deletedRuns;
		}
		this.#totalSequences -= removed;
		return removed;
	}

	/**
	 * O(log R) binary-search membership check (zero allocations).
	 * @param authorSequence - Candidate sequence ordinal.
	 * @returns True if covered by any coalesced run.
	 */
	has(authorSequence: number): boolean {
		if (!isValidDurableAuthorSequence(authorSequence) || this.#runCount === 0) return false;
		let lo = 0;
		let hi = this.#runCount - 1;
		const data = this.#data;
		while (lo <= hi) {
			const mid = (lo + hi) >>> 1;
			const start = data[mid * 2] as number;
			if (authorSequence < start) {
				hi = mid - 1;
			} else if (authorSequence > (data[mid * 2 + 1] as number)) {
				lo = mid + 1;
			} else {
				return true;
			}
		}
		return false;
	}

	/**
	 * O(log R) binary-search lookup returning the enclosing coalesced inclusive range.
	 * @param authorSequence - Candidate sequence ordinal.
	 * @returns Covering inclusive `[startSeq, endSeq]` range, or undefined.
	 */
	findRange(authorSequence: number): CoalescedSequenceRange | undefined {
		if (!isValidDurableAuthorSequence(authorSequence) || this.#runCount === 0) return undefined;
		let lo = 0;
		let hi = this.#runCount - 1;
		const data = this.#data;
		while (lo <= hi) {
			const mid = (lo + hi) >>> 1;
			const start = data[mid * 2] as number;
			const end = data[mid * 2 + 1] as number;
			if (authorSequence < start) {
				hi = mid - 1;
			} else if (authorSequence > end) {
				lo = mid + 1;
			} else {
				return Object.freeze({ startSeq: start, endSeq: end });
			}
		}
		return undefined;
	}

	/**
	 * O(log R) exact check whether every sequence in `[startSeq, endSeq]` is covered.
	 * Because adjacent runs are always maximally coalesced, a contiguous range is fully covered
	 * iff it lies completely inside a single run.
	 * @param startSeq - Inclusive start sequence.
	 * @param endSeq - Inclusive end sequence.
	 * @returns True if `[startSeq, endSeq]` is completely covered.
	 */
	coversRange(startSeq: number, endSeq: number): boolean {
		assertValidInclusiveRange(startSeq, endSeq);
		const covering = this.findRange(startSeq);
		return covering !== undefined && covering.endSeq >= endSeq;
	}

	/**
	 * Returns a detached frozen snapshot of all coalesced inclusive `[startSeq, endSeq]` runs.
	 * @returns Frozen sorted disjoint inclusive runs.
	 */
	toInclusiveRanges(): readonly CoalescedSequenceRange[] {
		const out = new Array<CoalescedSequenceRange>(this.#runCount);
		const data = this.#data;
		for (let i = 0; i < this.#runCount; i += 1) {
			out[i] = Object.freeze({
				startSeq: data[i * 2] as number,
				endSeq: data[i * 2 + 1] as number,
			});
		}
		return Object.freeze(out);
	}

	/**
	 * Returns a detached frozen snapshot of all coalesced runs in half-open `{ from, to }` form
	 * matching `DurableIssuanceGapRange` (`1 <= from < to <= Number.MAX_SAFE_INTEGER`) so every
	 * exported range round-trips losslessly through `addHalfOpenGap(from, to)`.
	 * Throws `DurableIssuanceInvalidArgumentError` if any run includes `Number.MAX_SAFE_INTEGER`
	 * (which has no safe-integer exclusive upper bound; use `toInclusiveRanges()` for the full domain).
	 * @returns Frozen sorted disjoint half-open intervals `[from, to)`.
	 */
	toHalfOpenRanges(): readonly Readonly<{ readonly from: number; readonly to: number }>[] {
		const out = new Array<Readonly<{ readonly from: number; readonly to: number }>>(this.#runCount);
		const data = this.#data;
		for (let i = 0; i < this.#runCount; i += 1) {
			const endSeq = data[i * 2 + 1] as number;
			if (endSeq >= Number.MAX_SAFE_INTEGER) {
				throw new DurableIssuanceInvalidArgumentError(
					"cannot represent MAX_SAFE_INTEGER as a safe-integer half-open exclusive upper bound; use toInclusiveRanges()"
				);
			}
			out[i] = Object.freeze({
				from: data[i * 2] as number,
				to: endSeq + 1,
			});
		}
		return Object.freeze(out);
	}

	/** Removes all stored runs while retaining allocated slab capacity. */
	clear(): void {
		this.#runCount = 0;
		this.#totalSequences = 0;
	}

	/** Creates an independent deep copy of this packed range set. */
	clone(): PackedSequenceGapRanges {
		const copy = new PackedSequenceGapRanges(Math.max(1, this.#runCount));
		if (this.#runCount > 0) {
			copy.#data.set(this.#data.subarray(0, this.#runCount * 2), 0);
			copy.#runCount = this.#runCount;
			copy.#totalSequences = this.#totalSequences;
		}
		return copy;
	}
}
