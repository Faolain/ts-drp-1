import type { V3RoomSession } from "@ts-drp/node/v3-room";

import type { V3RoomSuccessorDelivery } from "./successor-delivery.js";

type StorageRoom = Pick<V3RoomSession, "historyStorage" | "onHistoryStorage">;

/**
 * What a page says while a room's changes cannot be saved, on this device or on its host's. It goes away by
 * itself, as the room goes on by itself once they can be saved again.
 * @param room - The open room, if any.
 * @param delivery - The room's successor delivery, which knows what the host last said about its own storage.
 * @param ownChanges - What happens meanwhile to a change made here, when it is this device that cannot save.
 * @returns The notice, or undefined while everything can be saved.
 */
export function v3RoomStorageNotice(
	room: StorageRoom | undefined,
	delivery: Pick<V3RoomSuccessorDelivery, "creatorStorage"> | undefined,
	ownChanges = "New changes are refused until it can."
): string | undefined {
	if (room === undefined) return undefined;
	const own = room.historyStorage?.() ?? { state: "ready" as const };
	if (own.state === "full")
		return own.reason === "device-storage"
			? `This device cannot save right now; its storage is probably full. ${ownChanges} Free some space: the room then goes on by itself, and nothing saved so far is lost.`
			: "The room's saved history has reached its limit on this device, so new changes are refused.";
	if (delivery?.creatorStorage().state === "full")
		return "The room's host cannot save right now. Changes made here are kept and reach the host once it can; this notice then goes away.";
	return undefined;
}

/**
 * Waits until this device can save the room's changes again.
 * @param room - The open room.
 * @param signal - Stops the wait (the page closes the room).
 * @returns Settles once it can, or once the signal is aborted.
 */
export function v3RoomCanSave(room: StorageRoom, signal: AbortSignal): Promise<void> {
	return new Promise((resolve) => {
		const check = (): void => {
			if (!signal.aborted && room.historyStorage?.().state === "full") return;
			stop?.();
			signal.removeEventListener("abort", check);
			resolve();
		};
		const stop = room.onHistoryStorage?.(check);
		signal.addEventListener("abort", check);
		check();
	});
}
