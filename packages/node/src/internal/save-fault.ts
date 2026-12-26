// When a device cannot save (a full disk, an exhausted browser quota, a store that refuses a write for
// now), the live plane that failed to save stops admitting and remembers why: a save fault. The room
// recovers from it by itself once saving works again. Everything else that stops a plane (corruption, a
// fork, a record that does not authenticate) is not a save fault and stays stopped until the room is
// opened again.

import { isStorageFullError } from "@ts-drp/storage";

/** Why a live plane could not save, and what it takes to go on. */
export interface V3SaveFault {
	readonly error: unknown;
	/**
	 * False: nothing but the write failed, so the plane goes on once its unsaved rows are saved.
	 * True: what reached the stores is not known in memory, so the plane is rebuilt from the stores.
	 */
	readonly reopen: boolean;
}

/** SQLite's errors, from either SQLite, and IndexedDB's (DOMException) carry a number. */
function isDatabaseError(error: unknown): boolean {
	if (error === null || typeof error !== "object") return false;
	const { code, errcode, resultCode } = error as Record<string, unknown>;
	return [code, errcode, resultCode].some((value) => typeof value === "number");
}

/**
 * Whether a failure is one of saving that can pass: a full disk or quota, or a store that refused or
 * could not confirm one write. A store's own logical bounds, corruption and conflicts are not.
 * @param error - The failure, or a store's refusal record.
 * @returns True when trying again later can succeed.
 */
export function isPassingSaveFailure(error: unknown): boolean {
	let passing = isStorageFullError(error);
	const seen = new Set<unknown>();
	for (const queue = [error]; queue.length > 0; ) {
		const current = queue.pop();
		if (current === null || typeof current !== "object" || seen.has(current)) continue;
		seen.add(current);
		const { cause, code, errcode, errors, kind, ok, resultCode, retryClass } = current as Record<string, unknown>;
		// SQLITE_CORRUPT and SQLITE_NOTADB, from either SQLite: the store is damaged, whatever else the failure says.
		const sqlite = typeof errcode === "number" ? errcode : typeof resultCode === "number" ? resultCode : 0;
		if ((sqlite & 0xff) === 11 || (sqlite & 0xff) === 26) return false;
		// The live journal's refusal: the write rolled back, or its commit could not be read back.
		if (ok === false && (kind === "substrate-failure" || kind === "outcome-unknown")) passing = true;
		// An issue whose intent was saved ends so whatever stopped it: a signer that refused is no failure to save.
		if (code === "ISSUANCE_OUTCOME_UNKNOWN" && (cause === undefined || isDatabaseError(cause))) passing = true;
		// "resource-exhausted" alone is also how a store names its own row and byte bounds.
		if (code === "ISSUANCE_SUBSTRATE_FAILURE" && retryClass === "transient") passing = true;
		queue.push(cause);
		if (Array.isArray(errors)) queue.push(...errors);
	}
	return passing;
}

/**
 * Whether a failed write is known to have left nothing behind.
 * @param error - The failure, or a store's refusal record.
 * @returns False when the write may be durable although it was reported as failed.
 */
export function leftNothingSaved(error: unknown): boolean {
	return typeof error === "object" && error !== null && Reflect.get(error, "kind") === "substrate-failure";
}
