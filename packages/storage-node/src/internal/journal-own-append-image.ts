import { compareBytes } from "@ts-drp/canonical";
import {
	createJournalRetirementImageCapture,
	type JournalRetirementCapturedFrame,
	journalRetirementImageOfCapturedFrames,
	LIVE_JOURNAL_RETIREMENT_LIMITS,
	type LiveJournalRetirementImage,
	type LiveJournalScope,
} from "@ts-drp/live-journal";

import { type JournalImageEntry, type JournalImageRowKey, journalImageRowKey } from "./journal-image-memo.js";

// The live journal's retirement image after our own append (delta program Q1, under D-Q;
// packages/storage-node/formal/journal-own-append-image.qnt).
//
// A source-bound append inserts, inside one BEGIN IMMEDIATE transaction, exactly one accepted row (the scope's
// next journal sequence) and moves that scope's next_journal_sequence by one; the retirement control row it also
// advances is not an image row, and the advance's only image write is clearing, by primary key, the closed membership
// of each scope a completed drain sheds. The image after the append is then exactly the image before it with those scope rows
// replaced and the new row inserted in scan order, provided (all checked by appendAccepted): the rows before were
// verified in that same transaction (an image memo entry the transaction's own scan, match or unchanged answer
// returned, with frames); no own statement changed a row between that proof and the INSERT; the INSERT and the
// header UPDATE moved total_changes() by exactly two (total_changes counts every row any statement or trigger
// program inserts, updates or deletes); the mutation advance moved it by exactly its control upsert plus one per shed
// scope whose verified row held a membership; and no DDL ran. The changed rows are read back by key, captured exactly as a scan captures them, and
// the image is assembled from the frames' exact row syntax (journalRetirementImageOfCapturedFrames) instead of
// scanning and capturing every retained row again. The entry is remembered without currency (the rows are
// uncommitted: it then answers only a full row-by-row match) and adopted under the connection's currency only after
// the COMMIT, as the drain CAS does (row 91): data_version unchanged since the transaction began and total_changes
// not moved after the derivation.
//
// What is carried is G11's form plus row 91's own-write delta, not cached state (golden-path-guarantees.md:90).
// Debug mode (TS_DRP_DEBUG_QUOTE_STATE=1) also captures every derived image in full and refuses any divergence.

/** The rows, frames (undefined over the frames' ceiling) and image after an own append. */
export type OwnAppendImage = Readonly<{
	rows: readonly JournalImageRowKey[];
	frames: readonly Uint8Array[] | undefined;
	image: LiveJournalRetirementImage;
}>;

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
 * Whether the verified entry's row of a scope holds a closed membership (a scan drops a NULL membership column).
 * @param entry - A verified entry.
 * @param scope - The scope.
 * @returns Whether that scope's row is present with a membership; undefined when the row is absent.
 */
export function scopeRowHasMembership(
	entry: Readonly<JournalImageEntry>,
	scope: LiveJournalScope
): boolean | undefined {
	for (const row of entry.rows) {
		if (row[0] !== "scopes") continue;
		const key = frameKey(row);
		if (key === undefined || key[0] !== scope.objectId || key[1] !== scope.epoch || key[2] !== scope.anchorDigest)
			continue;
		for (let index = 1; index < row.length; index += 2) if (row[index] === "closed_membership_bytes") return true;
		return false;
	}
	return undefined;
}

/**
 * The verified entry's rows with the append's scope rows replaced and its accepted row inserted, with the exact image.
 * @param entry - The entry verified for the rows before the append, in the same transaction.
 * @param scope - The appended scope.
 * @param scopeRows - Every scope row the append wrote (the appended scope's header, and any scope whose membership
 * the mutation advance cleared), each captured exactly as a scan captures it after the append.
 * @param acceptedRow - The appended accepted row, captured exactly as a scan captures it.
 * @returns The post-append rows, frames and image, or undefined when the entry has no frames, a written scope row is
 * not exactly one of its rows, the accepted row's key is already present, a key cannot be ordered, or a frame is not
 * of the capture's exact shape (the caller then captures in full). The frames are kept only while their total is
 * within the frames' byte ceiling, as a frameless capture keeps them; over it they are undefined (a framed point read
 * then captures, and refuses, as before).
 */
export function deriveOwnAppend(
	entry: Readonly<JournalImageEntry>,
	scope: LiveJournalScope,
	scopeRows: readonly Readonly<Record<string, unknown>>[],
	acceptedRow: Readonly<Record<string, unknown>>
): OwnAppendImage | undefined {
	return deriveOwnAppendBatch(entry, scope, scopeRows, [acceptedRow]);
}

/**
 * The verified entry's rows with the batch append's scope rows replaced and its N accepted rows
 * inserted in scan order, with the exact canonical retirement image (SB5, journal-write-behind-batch.qnt).
 * @param entry - The entry verified for the rows before the batch append, in the same transaction.
 * @param scope - The appended scope.
 * @param scopeRows - Every scope row the batch append wrote (the appended scope's header, and any shed scopes).
 * @param acceptedRows - The N appended accepted rows in ascending `journal_sequence` order.
 * @returns The post-batch rows, frames and image, or undefined when full capture is required.
 */
export function deriveOwnAppendBatch(
	entry: Readonly<JournalImageEntry>,
	scope: LiveJournalScope,
	scopeRows: readonly Readonly<Record<string, unknown>>[],
	acceptedRows: readonly Readonly<Record<string, unknown>>[]
): OwnAppendImage | undefined {
	const frames = entry.frames;
	if (frames === undefined || frames.length !== entry.rows.length || acceptedRows.length === 0) return undefined;
	if (
		!scopeRows.some(
			(row) => row.object_id === scope.objectId && row.epoch === scope.epoch && row.anchor_digest === scope.anchorDigest
		)
	)
		return undefined;
	// Each written scope row: its key, row key and frame, captured as a scan captures it.
	const written: { key: readonly unknown[]; row: JournalImageRowKey; frame: Uint8Array; used: boolean }[] = [];
	const insertedEntries: { key: readonly unknown[]; row: JournalImageRowKey; frame: Uint8Array }[] = [];
	const capture = createJournalRetirementImageCapture();
	try {
		for (const row of scopeRows) {
			if (row.object_id !== scope.objectId) return undefined;
			const key = [row.object_id, row.epoch, row.anchor_digest];
			const rowKey = journalImageRowKey("scopes", row),
				frame = capture.append("scopes", row, key);
			if (rowKey === undefined || frame === undefined || written.some((other) => compareKeys(other.key, key) === 0))
				return undefined;
			written.push({ key, row: rowKey, frame, used: false });
		}
		for (const acceptedRow of acceptedRows) {
			if (
				acceptedRow.object_id !== scope.objectId ||
				acceptedRow.epoch !== scope.epoch ||
				acceptedRow.anchor_digest !== scope.anchorDigest ||
				!Number.isSafeInteger(acceptedRow.journal_sequence)
			)
				return undefined;
			const acceptedKey = [scope.objectId, scope.epoch, scope.anchorDigest, acceptedRow.journal_sequence];
			const acceptedRowKey = journalImageRowKey("accepted_entries", acceptedRow);
			if (acceptedRowKey === undefined) return undefined;
			const acceptedFrame = capture.append("accepted_entries", acceptedRow, acceptedKey);
			if (acceptedFrame === undefined) return undefined;
			if (insertedEntries.length > 0) {
				const prev = insertedEntries[insertedEntries.length - 1]!;
				const ord = compareKeys(prev.key, acceptedKey);
				if (ord === undefined || ord >= 0) return undefined;
			}
			insertedEntries.push({ key: acceptedKey, row: acceptedRowKey, frame: acceptedFrame });
		}
	} catch {
		return undefined;
	} finally {
		capture.release();
	}
	const rows: JournalImageRowKey[] = [],
		kept: Uint8Array[] = [],
		captured: JournalRetirementCapturedFrame[] = [];
	const push = (row: JournalImageRowKey, bytes: Uint8Array, key: readonly unknown[]): void => {
		rows.push(row);
		kept.push(bytes);
		captured.push({ table: row[0] as string, key, bytes });
	};
	let nextInsert = 0;
	for (let index = 0; index < entry.rows.length; index++) {
		const row = entry.rows[index],
			bytes = frames[index],
			key = row === undefined ? undefined : frameKey(row);
		if (row === undefined || bytes === undefined || key === undefined || typeof row[0] !== "string") return undefined;
		if (row[0] === "scopes") {
			const replacement =
				key[0] === scope.objectId ? written.find((other) => compareKeys(other.key, key) === 0) : undefined;
			if (replacement === undefined) push(row, bytes, key);
			else {
				if (replacement.used) return undefined;
				replacement.used = true;
				push(replacement.row, replacement.frame, replacement.key);
			}
			continue;
		}
		while (nextInsert < insertedEntries.length) {
			const pending = insertedEntries[nextInsert]!;
			const order = compareKeys(key, pending.key);
			if (order === undefined || order === 0) return undefined;
			if (order > 0) {
				push(pending.row, pending.frame, pending.key);
				nextInsert += 1;
			} else break;
		}
		push(row, bytes, key);
	}
	if (written.some((other) => !other.used)) return undefined;
	while (nextInsert < insertedEntries.length) {
		const pending = insertedEntries[nextInsert]!;
		push(pending.row, pending.frame, pending.key);
		nextInsert += 1;
	}
	const image = journalRetirementImageOfCapturedFrames(captured);
	if (image === undefined) return undefined;
	ownAppendWork.derived++;
	// Frames have their own byte ceiling (createJournalRetirementImageCapture): a capture over it keeps none.
	let frameBytes = 0;
	for (const bytes of kept) frameBytes += bytes.byteLength;
	return Object.freeze({
		rows: Object.freeze(rows),
		frames: frameBytes <= LIVE_JOURNAL_RETIREMENT_LIMITS.maxImageBytes ? Object.freeze(kept) : undefined,
		image,
	});
}
