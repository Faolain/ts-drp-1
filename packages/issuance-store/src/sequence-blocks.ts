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
	/**
	 * Ends the scope's active block in memory, as a restart does: its unused numbers are owed a gap record and are
	 * never signed. Moves of the block that are not saved yet can still be flushed.
	 */
	abandonReservedBlock(scope: DurableIssueScope): void;
	adoptIssued(input: DurableIssuanceAdoptIssuedInput): Promise<DurableIssuanceAdoptIssuedResult>;
	/**
	 * Saves the next moves of the block, in order. A move that is already saved with the same bytes is skipped, so a
	 * save that failed or whose outcome is unknown can be repeated.
	 */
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
