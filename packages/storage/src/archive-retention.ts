import type { ArchiveStorageCapacity } from "./archive.js";

/**
 * What an archive store does when a write no longer fits its budget: refuse it, or first delete the oldest
 * archived segments. Local custody only. The signed index root, its size and the ordinals never change; a
 * deleted segment can just no longer be served from here.
 */
export type ArchiveWhenFull = "refuse" | "delete-oldest";

/** The archive's oldest kept segment. Everything from it to the index position is kept, without gaps. */
export interface ArchiveKeptRange {
	/** Equal to the index size (never in a store with a completed append) or the leaf of the oldest kept segment. */
	readonly firstLeafIndex: number;
	/** The first record ordinal of that segment. */
	readonly firstOrdinal: number;
}

/** An archive that nothing was deleted from. */
export const COMPLETE_ARCHIVE: ArchiveKeptRange = Object.freeze({ firstLeafIndex: 0, firstOrdinal: 0 });

/** Limits of one operation; a policy adds the limits of the whole archive. */
export type ArchiveOperationLimits = Omit<ArchiveStorageCapacity, "maxTotalEncodedBytes" | "maxArtifacts">;

export interface ArchiveRetentionPolicy {
	readonly capacity: ArchiveStorageCapacity;
	readonly whenFull: ArchiveWhenFull;
}

/** The index roots of the deleted prefix that later proofs still need: at most one per level, twice in flight. */
const INDEX_ROOTS_BYTES = 16_384;
/** Every stored artifact is charged more than this for its reference alone, which spells out a 64-digit digest. */
const LEAST_ARTIFACT_CHARGE = 64;
/** This share of the budget is kept free ahead of need, so that no message waits for a deletion. */
const HEADROOM_SHARE = 16;

/**
 * The smallest budget a rolling archive can always continue in: the newest append is never deleted (an interrupted
 * close reads it again), and the next two appends are reserved before they are signed.
 * @param limits - The limits of one append and of the control record.
 * @returns Bytes.
 */
export function minimumRollingArchiveBytes(
	limits: Pick<ArchiveStorageCapacity, "maxAppendEncodedBytes" | "maxControlBytes">
): number {
	return 3 * limits.maxAppendEncodedBytes + limits.maxControlBytes + INDEX_ROOTS_BYTES;
}

/**
 * Keeps the newest history that fits a storage budget and deletes the oldest ahead of need.
 * @param limits - Limits of one operation.
 * @param budgetBytes - The most the archive may store.
 * @returns The store's capacity and its behaviour when full.
 */
export function rollingArchivePolicy(limits: ArchiveOperationLimits, budgetBytes: number): ArchiveRetentionPolicy {
	if (!Number.isSafeInteger(budgetBytes) || budgetBytes < minimumRollingArchiveBytes(limits))
		throw new RangeError(`a rolling archive needs a budget of at least ${minimumRollingArchiveBytes(limits)} bytes`);
	return Object.freeze({
		// The count follows from the bytes, so that it can never be the limit that cuts in.
		capacity: Object.freeze({
			...limits,
			maxTotalEncodedBytes: budgetBytes,
			maxArtifacts: Math.max(Math.ceil(budgetBytes / LEAST_ARTIFACT_CHARGE), 3 * limits.maxAppendArtifacts),
		}),
		whenFull: "delete-oldest" as const,
	});
}

/**
 * Keeps everything: no limit of ours, only the disk's, and nothing is ever deleted.
 * @param limits - Limits of one operation.
 * @returns The store's capacity and its behaviour when full.
 */
export function keepEverythingArchivePolicy(limits: ArchiveOperationLimits): ArchiveRetentionPolicy {
	return Object.freeze({
		capacity: Object.freeze({
			...limits,
			maxTotalEncodedBytes: Number.MAX_SAFE_INTEGER,
			maxArtifacts: Number.MAX_SAFE_INTEGER,
		}),
		whenFull: "refuse" as const,
	});
}

/**
 * The free space a rolling archive restores in the background.
 * @param capacity - The archive's capacity.
 * @returns Bytes.
 */
export function rollingArchiveHeadroom(capacity: ArchiveStorageCapacity): number {
	return Math.floor(capacity.maxTotalEncodedBytes / HEADROOM_SHARE);
}

/** The totals an archive's control record carries. */
export interface ArchiveUsage {
	readonly storedArtifactBytes: number;
	readonly storedArtifacts: number;
	readonly storedArtifactMetadataBytes: number;
	readonly storedIndexMetadataBytes: number;
	readonly pending: Readonly<{ reservedBytes: number; reservedArtifacts: number }> | null;
	readonly capacityPromise: Readonly<{ reservedEncodedBytes: number; reservedArtifacts: number }> | null;
}

/**
 * What is left of an archive's limits once everything stored and everything reserved is counted.
 * @param usage - The archive's totals.
 * @param capacity - Its limits.
 * @returns Free bytes and artifacts; negative when over a limit.
 */
export function freeArchiveCapacity(
	usage: ArchiveUsage,
	capacity: ArchiveStorageCapacity
): Readonly<{ bytes: number; artifacts: number }> {
	return {
		bytes:
			capacity.maxTotalEncodedBytes -
			usage.storedArtifactBytes -
			usage.storedArtifactMetadataBytes -
			usage.storedIndexMetadataBytes -
			capacity.maxControlBytes -
			(usage.pending?.reservedBytes ?? 0) -
			(usage.capacityPromise?.reservedEncodedBytes ?? 0),
		artifacts:
			capacity.maxArtifacts -
			usage.storedArtifacts -
			(usage.pending?.reservedArtifacts ?? 0) -
			(usage.capacityPromise?.reservedArtifacts ?? 0),
	};
}

/**
 * The index nodes that no kept proof can name any more once the oldest kept leaf advances by one to `firstKept`.
 * A node goes when its parent's subtree is wholly deleted; the parent itself stays until its own parent's is, so
 * the roots of the largest deleted subtrees remain for the proofs of kept leaves and for later appends.
 * @param firstKept - The new oldest kept leaf.
 * @returns The nodes to delete, each named exactly once over the archive's life.
 */
export function deletedArchiveIndexNodes(firstKept: number): readonly Readonly<{ start: number; size: number }>[] {
	const nodes: { start: number; size: number }[] = [];
	for (let size = 1; firstKept > 0 && firstKept % (size * 2) === 0; size *= 2)
		nodes.push({ start: firstKept - size * 2, size }, { start: firstKept - size, size });
	return nodes;
}

/**
 * Whether a failure, or anything it was caused by, says that the device or the browser's quota is full.
 * @param error - The failure.
 * @returns True for an exhausted disk or quota; false for this archive's own limits.
 */
export function isStorageFullError(error: unknown): boolean {
	const seen = new Set<unknown>();
	for (const queue = [error]; queue.length > 0; ) {
		const current = queue.pop();
		if (current === null || typeof current !== "object" || seen.has(current)) continue;
		seen.add(current);
		const { name, code, errcode, cause, errors } = current as Record<string, unknown>;
		if (name === "QuotaExceededError" || code === "ARCHIVE_DISK_FULL" || code === "ENOSPC") return true;
		// SQLITE_FULL, with or without an extended code.
		if (code === "ERR_SQLITE_ERROR" && typeof errcode === "number" && (errcode & 0xff) === 13) return true;
		queue.push(cause);
		if (Array.isArray(errors)) queue.push(...errors);
	}
	return false;
}
