import { shuffled } from "./random-sample.js";
import type { ValidatedDrpRecord } from "./registry.js";

interface ReconciliationOptions {
	readonly maxRecords?: number;
	readonly now?: number;
	random?(): number;
}

/**
 * Unions validated record sets, retaining the highest fresh sequence per peer
 * and dropping both sides of an equal-sequence conflict. A union above
 * `maxRecords` is cut to a random part: the sources of a large room each answer
 * with other members, so a larger union is normal and no source is at fault.
 * @param recordSets - Independently validated source snapshots.
 * @param options - Internal clock, union bound, and random source overrides.
 * @returns A stable Peer-ID ordered snapshot.
 */
export function reconcileValidatedRecords(
	recordSets: readonly (readonly ValidatedDrpRecord[])[],
	options: ReconciliationOptions = {}
): readonly ValidatedDrpRecord[] {
	const now = options.now ?? Date.now();
	const maximum = options.maxRecords ?? Number.POSITIVE_INFINITY;
	const candidates = new Map<string, ValidatedDrpRecord>();
	const conflictedPeerIds = new Set<string>();

	for (const recordSet of recordSets) {
		for (const candidate of recordSet) {
			if (candidate.record.expiresAtMs <= now || conflictedPeerIds.has(candidate.record.peerId)) continue;
			const existing = candidates.get(candidate.record.peerId);
			if (existing === undefined) {
				candidates.set(candidate.record.peerId, candidate);
				continue;
			}
			if (candidate.record.sequence > existing.record.sequence) {
				candidates.set(candidate.record.peerId, candidate);
				continue;
			}
			if (
				candidate.record.sequence === existing.record.sequence &&
				candidate.record.signature !== existing.record.signature
			) {
				candidates.delete(candidate.record.peerId);
				conflictedPeerIds.add(candidate.record.peerId);
			}
		}
	}

	const union = [...candidates.values()];
	const kept = union.length > maximum ? shuffled(union, options.random ?? Math.random).slice(0, maximum) : union;
	return kept.sort((left, right) => left.record.peerId.localeCompare(right.record.peerId));
}
