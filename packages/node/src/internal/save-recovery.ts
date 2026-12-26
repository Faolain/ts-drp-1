// Whether this device can save the room, for the whole room, and how it goes on after it could not.
// Sources: the live plane (internal/save-fault.ts), a close, adoption or install that could not be
// written, and the creator's archive (creator-archive-keeper.ts). While any of them is unsaved the room
// says "full"; the plane's own fault is tried again with a bounded backoff until it is recovered.

import type { V3RoomHistoryStorageStatus, V3RoomStorageFullReason } from "./creator-archive-keeper.js";
import { isPassingSaveFailure } from "./save-fault.js";

/** Waits between the attempts to go on; the last one repeats. */
export const SAVE_RETRY_MS = [500, 1_000, 2_000, 5_000, 10_000] as const;
/** The room says it can save again only after an attempt that no new failure followed for this long. */
export const SAVE_SETTLED_MS = 1_500;

const READY: V3RoomHistoryStorageStatus = Object.freeze({ state: "ready" });
const DEVICE_FULL: V3RoomHistoryStorageStatus = Object.freeze({ state: "full", reason: "device-storage" });

/**
 * A local change was refused because this device cannot save now. Nothing of it was accepted: it can be
 * made again once `historyStorage()` says "ready".
 */
export class V3RoomSavingFailed extends TypeError {
	readonly code = "V3_ROOM_SAVING_FAILED" as const;
	/**
	 * @param reason - Why nothing can be saved.
	 * @param options - The failure itself, as the cause.
	 */
	constructor(
		readonly reason: V3RoomStorageFullReason = "device-storage",
		options?: ErrorOptions
	) {
		super("v3 room cannot save on this device now; it goes on by itself once it can", options);
		this.name = "V3RoomSavingFailed";
	}
}

/** Anything with a storage status of its own. */
interface WatchedStorage {
	status(): V3RoomHistoryStorageStatus;
	subscribe(listener: (status: V3RoomHistoryStorageStatus) => void): () => void;
}

export interface SaveRecovery {
	status(): V3RoomHistoryStorageStatus;
	subscribe(listener: (status: V3RoomHistoryStorageStatus) => void): () => void;
	/** The refusal for a new local change while the plane's fault is not recovered. */
	refusal(): V3RoomSavingFailed | undefined;
	/** The plane could not save, or must be rebuilt: tries to recover until it does. */
	planeFailed(error: unknown): void;
	/** The room rebuilt its plane from the stores for its own reasons: no attempt is needed for that any more. */
	planeRebuilt(): void;
	/** An epoch step could not be written; its owner tries it again. */
	stepFailed(error: unknown): void;
	/** The epoch step went through. */
	stepSucceeded(): void;
	/** The creator archive's own status, from now on. */
	watchArchive(archive: WatchedStorage): void;
	close(): void;
}

/**
 * Creates the room's save recovery.
 * @param recover - One attempt to go on; it rejects with a save failure to be tried again.
 * @param end - Called when an attempt failed for another reason: none follows.
 * @returns The recovery.
 */
export function createSaveRecovery(recover: () => Promise<void>, end: (error: unknown) => void): SaveRecovery {
	const listeners = new Set<(status: V3RoomHistoryStorageStatus) => void>();
	let fault: Readonly<{ error: unknown }> | undefined;
	let settling = false;
	let running = false;
	let failedAgain = false;
	let stopped = false;
	let stepUnsaved = false;
	let archive: V3RoomHistoryStorageStatus = READY;
	let attempts = 0;
	let timer: ReturnType<typeof setTimeout> | undefined;
	let reported = READY;
	let closed = false;

	const status = (): V3RoomHistoryStorageStatus =>
		archive.state === "full" ? archive : fault !== undefined || stepUnsaved ? DEVICE_FULL : READY;
	const report = (): void => {
		const next = status();
		if (closed || JSON.stringify(next) === JSON.stringify(reported)) return;
		reported = next;
		for (const listener of [...listeners]) {
			try {
				listener(next);
			} catch {
				// A listener's failure is its own.
			}
		}
	};
	const scheduleSaveRecovery = (milliseconds: number, callback: () => void): void => {
		if (timer !== undefined) clearTimeout(timer);
		timer = setTimeout(() => {
			timer = undefined;
			if (!closed) callback();
		}, milliseconds);
		(timer as { unref?(): void }).unref?.();
	};
	// New changes are let through now: they are the proof that saving works.
	const settle = (): void => {
		settling = true;
		scheduleSaveRecovery(SAVE_SETTLED_MS, () => {
			settling = false;
			fault = undefined;
			attempts = 0;
			report();
		});
	};
	const retry = (): void =>
		scheduleSaveRecovery(SAVE_RETRY_MS[Math.min(attempts++, SAVE_RETRY_MS.length - 1)] ?? 10_000, () => void attempt());
	const attempt = async (): Promise<void> => {
		running = true;
		failedAgain = false;
		let failure: Readonly<{ error: unknown }> | undefined;
		try {
			await recover();
		} catch (error) {
			failure = { error };
		}
		running = false;
		if (closed) return;
		if (failure === undefined && !failedAgain) {
			// An epoch step the stores held half done is finished with the recovery; its owner may never try it again.
			stepUnsaved = false;
			settle();
		} else if (failedAgain || isPassingSaveFailure(failure?.error))
			// Saving failed again meanwhile: whatever the attempt then ended with only follows from that.
			retry();
		else {
			// Any other failure is not one of saving: the room ends, and does not say that it goes on.
			stopped = true;
			fault = undefined;
			stepUnsaved = false;
			report();
			end(failure?.error);
		}
	};
	return Object.freeze({
		status,
		subscribe: (listener: (next: V3RoomHistoryStorageStatus) => void): (() => void) => {
			listeners.add(listener);
			return (): void => {
				listeners.delete(listener);
			};
		},
		refusal: (): V3RoomSavingFailed | undefined =>
			fault === undefined || settling ? undefined : new V3RoomSavingFailed("device-storage", { cause: fault.error }),
		planeFailed: (error: unknown): void => {
			if (closed || stopped) return;
			fault ??= Object.freeze({ error });
			failedAgain = true;
			if (settling) {
				settling = false;
				retry();
			} else if (!running && timer === undefined) retry();
			report();
		},
		planeRebuilt: (): void => {
			if (!closed && !stopped && !running && fault !== undefined && !settling) settle();
		},
		stepFailed: (error: unknown): void => {
			// A step that then fails for any other reason is no longer one that saving alone would finish.
			// One the archive already says is full is the archive's: it knows first when its append went through.
			stepUnsaved = !stopped && archive.state !== "full" && isPassingSaveFailure(error);
			report();
		},
		stepSucceeded: (): void => {
			stepUnsaved = false;
			report();
		},
		watchArchive: (watched: WatchedStorage): void => {
			archive = watched.status();
			watched.subscribe((next) => {
				archive = next;
				report();
			});
			report();
		},
		close: (): void => {
			// A closed room does not go on: it no longer says so.
			fault = undefined;
			stepUnsaved = false;
			report();
			closed = true;
			listeners.clear();
			if (timer !== undefined) clearTimeout(timer);
		},
	});
}
