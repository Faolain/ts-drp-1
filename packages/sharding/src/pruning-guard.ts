import type { PruningGuardDecision, SagaReservationRecord, TransferReservation } from "./types.js";

/**
 * Normative compaction guard (Track S, S3).
 *
 * Reservations are snapshot-critical state until terminal: a source shard MUST NOT prune an epoch that
 * contains an unreconciled `reserve`, and MUST NOT emit a snapshot that forgets one. Dropping such a record
 * loses the escrow, so the asset could neither be finalized nor returned to its owner.
 */

function assertEpoch(name: string, epoch: number): void {
	// A NaN or fractional epoch equals no reserveEpoch, so it would silently pass the guard.
	if (!Number.isSafeInteger(epoch) || epoch < 0) throw new TypeError(`${name} must be a non-negative safe integer`);
}

/** Ascending, de-duplicated epochs that still hold at least one `reserved` (non-terminal) record. */
export function unreconciledReserveEpochs(reservations: Iterable<SagaReservationRecord>): readonly number[] {
	const epochs = new Set<number>();
	for (const record of reservations) {
		if (record.phase === "reserved") epochs.add(record.reserveEpoch);
	}
	return [...epochs].sort((a, b) => a - b);
}

/** Decides whether the single source epoch `candidateEpoch` may be pruned. */
export function evaluateSourceEpochPruning(
	reservations: Iterable<SagaReservationRecord>,
	candidateEpoch: number
): PruningGuardDecision {
	assertEpoch("candidateEpoch", candidateEpoch);
	return evaluateSourceRangePruning(reservations, candidateEpoch, candidateEpoch);
}

/** Decides whether the inclusive source epoch range `[fromEpoch, toEpoch]` may be pruned as one unit. */
export function evaluateSourceRangePruning(
	reservations: Iterable<SagaReservationRecord>,
	fromEpoch: number,
	toEpoch: number
): PruningGuardDecision {
	assertEpoch("fromEpoch", fromEpoch);
	assertEpoch("toEpoch", toEpoch);
	if (fromEpoch > toEpoch) throw new TypeError("fromEpoch must not exceed toEpoch");
	const unreconciled = [...reservations].filter((record) => record.phase === "reserved");
	const epochs = unreconciledReserveEpochs(unreconciled);
	const blockedEpoch = epochs.find((epoch) => epoch >= fromEpoch && epoch <= toEpoch);
	if (blockedEpoch === undefined) return { allowPrune: true, unreconciledReserveEpochs: epochs };
	return {
		allowPrune: false,
		reason: "unreconciled-reserve-in-epoch",
		blockedEpoch,
		blockingReservationDigests: unreconciled
			.filter((record) => record.reserveEpoch >= fromEpoch && record.reserveEpoch <= toEpoch)
			.map((record) => record.reservationDigest)
			.sort(),
		unreconciledReserveEpochs: epochs,
	};
}

const RESERVATION_FIELDS = [
	"assetId",
	"srcObjectId",
	"dstObjectId",
	"owner",
	"recipient",
	"nonce",
	"ttlEpochs",
	"metadataDigest",
] as const satisfies readonly (keyof TransferReservation)[];

const RECORD_FIELDS = [
	"reserveEpoch",
	"expiryEpoch",
	"phase",
	"opRef",
	"sealedAtEpoch",
] as const satisfies readonly (keyof SagaReservationRecord)[];

/**
 * Throws unless every unreconciled reserve in `beforeReservations` appears unchanged in `snapshotReservations`.
 * Compaction and snapshot transfer are not saga transitions, so any difference (a dropped record, but also a
 * changed phase, epoch or payload) is a violation. Terminal records may be dropped.
 */
export function assertSnapshotPreservesUnreconciledReserves(
	beforeReservations: Iterable<SagaReservationRecord>,
	snapshotReservations: Iterable<SagaReservationRecord>
): void {
	const snapshot = new Map<string, SagaReservationRecord>();
	for (const record of snapshotReservations) {
		if (snapshot.has(record.reservationDigest)) {
			throw new Error(`snapshot repeats reservation ${record.reservationDigest}`);
		}
		snapshot.set(record.reservationDigest, record);
	}
	for (const before of beforeReservations) {
		if (before.phase !== "reserved") continue;
		const after = snapshot.get(before.reservationDigest);
		if (after === undefined) {
			throw new Error(
				`snapshot dropped unreconciled reserve ${before.reservationDigest} from epoch ${before.reserveEpoch}`
			);
		}
		const changed =
			RECORD_FIELDS.find((field) => before[field] !== after[field]) ??
			RESERVATION_FIELDS.find((field) => before.reservation[field] !== after.reservation[field]);
		if (changed !== undefined) {
			throw new Error(`snapshot changed ${changed} of unreconciled reserve ${before.reservationDigest}`);
		}
	}
}
