// The room's care for its creator archive: it restores the archive's headroom in the background, so
// that no message waits for a deletion, and it knows when the archive cannot take the room's next
// epoch, so that everyone can be told, and until when.
//
// Every archive call of the room passes through `store`. The archive itself stays the only owner of
// its capacity; the keeper decides nothing about what is archived, certified or deleted.

import { type ArchiveCapacityDeclaration, type ArchiveStorage, isStorageFullError } from "@ts-drp/storage";

import { runInBackgroundLane } from "./cooperative-work.js";

/**
 * Whether the room's history can still be saved. "history-limit": the archive's own limit is reached and it was
 * told to keep everything it has. "device-storage": the disk, or the browser's storage for this site, is full.
 */
export type V3RoomHistoryStorageStatus =
	| Readonly<{ state: "ready" }>
	| Readonly<{ state: "full"; reason: V3RoomStorageFullReason }>;
export type V3RoomStorageFullReason = "history-limit" | "device-storage";

const READY: V3RoomHistoryStorageStatus = Object.freeze({ state: "ready" });
/** A close is followed by its adoption, which reads the archive: the deletion waits until that is over. */
export const ARCHIVE_TRIM_DELAY_MS = 1_000;
/** A refused reservation is offered again after these, so that a room continues by itself once there is room. */
const PROBE_MS = [1_000, 2_000, 5_000, 10_000] as const;

/**
 * Why a failure means that nothing more can be saved, if it does.
 * @param error - The failure, with its causes.
 * @returns The reason, or undefined for any other failure.
 */
export function storageFullReason(error: unknown): V3RoomStorageFullReason | undefined {
	if (isStorageFullError(error)) return "device-storage";
	const seen = new Set<unknown>();
	for (const queue = [error]; queue.length > 0; ) {
		const current = queue.pop();
		if (current === null || typeof current !== "object" || seen.has(current)) continue;
		seen.add(current);
		const { code, cause, errors } = current as Record<string, unknown>;
		if (code === "ARCHIVE_CAPACITY") return "history-limit";
		if (code === "V3_ROOM_SAVING_FAILED") return "device-storage";
		queue.push(cause);
		if (Array.isArray(errors)) queue.push(...errors);
	}
	return undefined;
}

export interface CreatorArchiveKeeper {
	/** The archive as the room uses it; closing it also ends the keeper. */
	readonly store: ArchiveStorage;
	status(): V3RoomHistoryStorageStatus;
	/** Restores the headroom soon, in the background: at open, for a room that was already full. */
	trimSoon(): void;
	/**
	 * A step of a close failed in any of the room's stores, which share one disk or browser quota with the archive.
	 * The room retries it by itself; until then nothing new can be saved for good.
	 */
	closeFailed(error: unknown): void;
	/** The room went on into its next epoch. */
	closeSucceeded(): void;
	/** A message was refused by any of the room's stores. */
	messageFailed(error: unknown): void;
	subscribe(listener: (status: V3RoomHistoryStorageStatus) => void): () => void;
}

/**
 * Watches over a creator archive.
 * @param archive - The opened archive.
 * @returns The keeper.
 */
export function keepCreatorArchive(archive: ArchiveStorage): CreatorArchiveKeeper {
	const listeners = new Set<(status: V3RoomHistoryStorageStatus) => void>();
	let status = READY;
	// The reservation that was refused; undefined when an append was: its close is retried by the room itself.
	let refused: ArchiveCapacityDeclaration | undefined;
	let reserved: ArchiveCapacityDeclaration | undefined;
	let probes = 0;
	let probeTimer: ReturnType<typeof setTimeout> | undefined;
	let trimTimer: ReturnType<typeof setTimeout> | undefined;
	let trimming: Promise<void> | undefined;
	let closed = false;

	const report = (next: V3RoomHistoryStorageStatus): void => {
		if (closed || JSON.stringify(next) === JSON.stringify(status)) return;
		status = next;
		for (const listener of [...listeners]) {
			try {
				listener(next);
			} catch {
				// A listener's failure is its own.
			}
		}
	};
	const timer = (callback: () => void, milliseconds: number): ReturnType<typeof setTimeout> => {
		const handle = setTimeout(callback, milliseconds);
		(handle as { unref?(): void }).unref?.();
		return handle;
	};
	const ready = (): void => {
		refused = undefined;
		probes = 0;
		if (probeTimer !== undefined) clearTimeout(probeTimer);
		probeTimer = undefined;
		report(READY);
	};
	const full = (reason: V3RoomStorageFullReason, declaration: ArchiveCapacityDeclaration | undefined): void => {
		refused = declaration;
		report(Object.freeze({ state: "full" as const, reason }));
		if (declaration === undefined || closed || probeTimer !== undefined) return;
		probeTimer = timer(
			() => {
				probeTimer = undefined;
				const waiting = refused;
				if (waiting === undefined || closed) return;
				void store.reserveCapacity(waiting).catch((error: unknown) => {
					// Refused for another reason: the room has moved on, and its next message reserves for itself.
					if (storageFullReason(error) === undefined) ready();
				});
			},
			PROBE_MS[Math.min(probes++, PROBE_MS.length - 1)] ?? 10_000
		);
	};
	const trimSoon = (delay = ARCHIVE_TRIM_DELAY_MS): void => {
		if (closed || trimTimer !== undefined || trimming !== undefined) return;
		trimTimer = timer(() => {
			trimTimer = undefined;
			// Each batch is one short transaction in a turn of its own; messages go in between.
			trimming = (async (): Promise<void> => {
				let again = false;
				try {
					while (!closed && (await runInBackgroundLane(() => archive.trim())).more);
				} catch {
					// Someone reads the archive, or the disk is full: a later turn, or the append itself, deletes.
					again = true;
				}
				trimming = undefined;
				if (again) trimSoon(10 * ARCHIVE_TRIM_DELAY_MS);
			})();
		}, delay);
	};
	const append = async <Result>(work: Promise<Result>): Promise<Result> => {
		try {
			return await work;
		} catch (error) {
			const reason = storageFullReason(error);
			if (reason !== undefined) full(reason, undefined);
			throw error;
		}
	};
	const store: ArchiveStorage = Object.freeze({
		inspect: () => archive.inspect(),
		reserveCapacity: async (declaration: ArchiveCapacityDeclaration) => {
			try {
				const promise = await archive.reserveCapacity(declaration);
				reserved = declaration;
				if (refused !== undefined) ready();
				return promise;
			} catch (error) {
				const reason = storageFullReason(error);
				if (reason !== undefined) full(reason, declaration);
				throw error;
			}
		},
		beginAppend: (input: Parameters<ArchiveStorage["beginAppend"]>[0]) => append(archive.beginAppend(input)),
		readAppendDeclaration: (input: Parameters<ArchiveStorage["readAppendDeclaration"]>[0]) =>
			archive.readAppendDeclaration(input),
		writeArtifact: (input: Parameters<ArchiveStorage["writeArtifact"]>[0]) => append(archive.writeArtifact(input)),
		prepareAppend: (input: Parameters<ArchiveStorage["prepareAppend"]>[0]) => append(archive.prepareAppend(input)),
		commitPreparedAppend: async (input: Parameters<ArchiveStorage["commitPreparedAppend"]>[0]) => {
			const position = await append(archive.commitPreparedAppend(input));
			ready();
			trimSoon();
			return position;
		},
		acquireRead: (expected: Parameters<ArchiveStorage["acquireRead"]>[0]) => archive.acquireRead(expected),
		trim: () => archive.trim(),
		close: async (): Promise<void> => {
			closed = true;
			listeners.clear();
			if (probeTimer !== undefined) clearTimeout(probeTimer);
			if (trimTimer !== undefined) clearTimeout(trimTimer);
			await trimming;
			await archive.close();
		},
	});
	return Object.freeze({
		store,
		status: () => status,
		trimSoon: (): void => trimSoon(),
		closeFailed: (error: unknown): void => {
			const reason = storageFullReason(error);
			if (reason !== undefined) full(reason, undefined);
		},
		closeSucceeded: (): void => {
			if (status.state === "full" && refused === undefined) ready();
		},
		messageFailed: (error: unknown): void => {
			const reason = storageFullReason(error);
			// An unfinished close stays the reason; otherwise the last reservation, offered again, finds the end.
			if (reason !== undefined && status.state === "ready" && reserved !== undefined) full(reason, reserved);
		},
		subscribe: (listener: (next: V3RoomHistoryStorageStatus) => void): (() => void) => {
			listeners.add(listener);
			return () => {
				listeners.delete(listener);
			};
		},
	});
}
