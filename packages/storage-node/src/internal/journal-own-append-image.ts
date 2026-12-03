import { compareBytes } from "@ts-drp/canonical";
import {
	createJournalRetirementImageCapture,
	type JournalRetirementCapturedFrame,
	journalRetirementImageOfCapturedFrames,
	type LiveJournalScope,
} from "@ts-drp/live-journal";

import { type JournalImageEntry, type JournalImageRowKey, journalImageRowKey } from "./journal-image-memo.js";
import type { DerivedResidual } from "./journal-residual-image.js";

// The live journal's retirement image after our own append (delta program Q1, under D-Q;
// packages/storage-node/formal/journal-own-append-image.qnt).
//
// A source-bound append inserts, inside one BEGIN IMMEDIATE transaction, exactly one accepted row (the scope's
// next journal sequence) and moves that scope's next_journal_sequence by one; the retirement control row it also
// advances is not an image row. The image after the append is then exactly the image before it with that scope row
// replaced and the new row inserted in scan order, provided (all checked by appendAccepted): the rows before were
// verified in that same transaction (an image memo entry the transaction's own scan, match or unchanged answer
// returned, with frames); no own statement changed a row between that proof and the INSERT; the INSERT and the
// header UPDATE moved total_changes() by exactly two (total_changes counts every row any statement or trigger
// program inserts, updates or deletes); the mutation advance cleared no scope's membership (its only other image
// write); and no DDL ran. The two changed rows are read back by key, captured exactly as a scan captures them, and
// the image is assembled from the frames' exact row syntax (journalRetirementImageOfCapturedFrames) instead of
// scanning and capturing every retained row again. The entry is remembered without currency (the rows are
// uncommitted: it then answers only a full row-by-row match) and adopted under the connection's currency only after
// the COMMIT, as the drain CAS does (row 91): data_version unchanged since the transaction began and total_changes
// not moved after the derivation.
//
// What is carried is G11's form plus row 91's own-write delta, not cached state (golden-path-guarantees.md:90).
// Debug mode (TS_DRP_DEBUG_QUOTE_STATE=1) also captures every derived image in full and refuses any divergence.

/** Work counts of own-append image derivation in this process. Measurement only, never authority. */
export interface JournalOwnAppendImageCounts {
	/** Post-append images derived from the verified pre-image and the two rows the append wrote. */
	readonly derived: number;
	/** Derivations also captured in full and compared (debug mode). */
	readonly crossChecked: number;
}
const ownAppendWork = { derived: 0, crossChecked: 0 };

/** @returns This process's own-append image derivation counts so far. */
export function journalOwnAppendImageCounts(): JournalOwnAppendImageCounts {
	return Object.freeze({ ...ownAppendWork });
}

/** Records one debug-mode cross-check (the caller compared a full capture). */
export function countOwnAppendCrossCheck(): void {
	ownAppendWork.crossChecked++;
}

/** @returns Whether the D-Q debug cross-check is on (TS_DRP_DEBUG_QUOTE_STATE=1). */
export function ownWriteImageDebug(): boolean {
	const env = (globalThis as { process?: { env?: Record<string, string | undefined> } }).process?.env;
	return env?.TS_DRP_DEBUG_QUOTE_STATE === "1";
}

const encoder = new TextEncoder();

function frameKey(row: JournalImageRowKey): readonly unknown[] | undefined {
	const table = row[0];
	if (row[1] !== "object_id" || row[3] !== "epoch" || row[5] !== "anchor_digest") return undefined;
	if (table === "scopes") return [row[2], row[4], row[6]];
	if (table !== "accepted_entries" || row[7] !== "journal_sequence") return undefined;
	return [row[2], row[4], row[6], row[8]];
}

// SQLite's ORDER BY epoch, anchor_digest, journal_sequence: integers numerically, TEXT by BINARY collation (UTF-8
// bytes). Anything else is not ordered here (undefined: the caller captures in full).
function compareKeys(left: readonly unknown[], right: readonly unknown[]): number | undefined {
	for (let index = 1; index < Math.max(left.length, right.length); index++) {
		const a = left[index],
			b = right[index];
		if (typeof a === "number" && typeof b === "number") {
			if (!Number.isSafeInteger(a) || !Number.isSafeInteger(b)) return undefined;
			if (a !== b) return a < b ? -1 : 1;
		} else if (typeof a === "string" && typeof b === "string") {
			const order = compareBytes(encoder.encode(a), encoder.encode(b));
			if (order !== 0) return order;
		} else return undefined;
	}
	return 0;
}

/**
 * The verified entry's rows with the append's scope row replaced and its accepted row inserted, with the exact image.
 * @param entry - The entry verified for the rows before the append, in the same transaction.
 * @param scope - The appended scope.
 * @param scopeRow - The scope row after the append, captured exactly as a scan captures it.
 * @param acceptedRow - The appended accepted row, captured exactly as a scan captures it.
 * @returns The post-append rows, frames and image, or undefined when the entry has no frames, the scope row is not
 * exactly one of its rows, the accepted row's key is already present, a key cannot be ordered, or a frame is not of
 * the capture's exact shape (the caller then captures in full).
 */
export function deriveOwnAppend(
	entry: Readonly<JournalImageEntry>,
	scope: LiveJournalScope,
	scopeRow: Readonly<Record<string, unknown>>,
	acceptedRow: Readonly<Record<string, unknown>>
): DerivedResidual | undefined {
	const frames = entry.frames;
	if (frames === undefined || frames.length !== entry.rows.length) return undefined;
	const scopeKey = [scope.objectId, scope.epoch, scope.anchorDigest];
	const acceptedKey = [...scopeKey, acceptedRow.journal_sequence];
	if (
		scopeRow.object_id !== scope.objectId || scopeRow.epoch !== scope.epoch || scopeRow.anchor_digest !== scope.anchorDigest ||
		acceptedRow.object_id !== scope.objectId || acceptedRow.epoch !== scope.epoch ||
		acceptedRow.anchor_digest !== scope.anchorDigest || !Number.isSafeInteger(acceptedRow.journal_sequence)
	)
		return undefined;
	const scopeRowKey = journalImageRowKey("scopes", scopeRow),
		acceptedRowKey = journalImageRowKey("accepted_entries", acceptedRow);
	if (scopeRowKey === undefined || acceptedRowKey === undefined) return undefined;
	let scopeFrame: Uint8Array | undefined, acceptedFrame: Uint8Array | undefined;
	const capture = createJournalRetirementImageCapture();
	try {
		scopeFrame = capture.append("scopes", scopeRow, scopeKey);
		acceptedFrame = capture.append("accepted_entries", acceptedRow, acceptedKey);
	} catch {
		return undefined;
	} finally {
		capture.release();
	}
	if (scopeFrame === undefined || acceptedFrame === undefined) return undefined;
	const rows: JournalImageRowKey[] = [],
		kept: Uint8Array[] = [],
		captured: JournalRetirementCapturedFrame[] = [];
	const push = (row: JournalImageRowKey, bytes: Uint8Array, key: readonly unknown[]): void => {
		rows.push(row);
		kept.push(bytes);
		captured.push({ table: row[0] as string, key, bytes });
	};
	let replaced = 0,
		inserted = false;
	for (let index = 0; index < entry.rows.length; index++) {
		const row = entry.rows[index],
			bytes = frames[index],
			key = row === undefined ? undefined : frameKey(row);
		if (row === undefined || bytes === undefined || key === undefined || typeof row[0] !== "string") return undefined;
		if (row[0] === "scopes") {
			if (compareKeys(key, scopeKey) === 0 && key[0] === scope.objectId) {
				replaced++;
				push(scopeRowKey, scopeFrame, scopeKey);
			} else push(row, bytes, key);
			continue;
		}
		if (!inserted) {
			const order = compareKeys(key, acceptedKey);
			if (order === undefined || order === 0) return undefined;
			if (order > 0) {
				push(acceptedRowKey, acceptedFrame, acceptedKey);
				inserted = true;
			}
		}
		push(row, bytes, key);
	}
	if (replaced !== 1) return undefined;
	if (!inserted) push(acceptedRowKey, acceptedFrame, acceptedKey);
	const image = journalRetirementImageOfCapturedFrames(captured);
	if (image === undefined) return undefined;
	ownAppendWork.derived++;
	return Object.freeze({ rows: Object.freeze(rows), frames: Object.freeze(kept), image });
}
