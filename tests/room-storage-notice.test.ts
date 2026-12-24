import { expect, it, vi } from "vitest";

import { createV3RoomRolloverPolicy, V3RoomStorageFull } from "../examples/v3-room/src/rollover.js";
import { v3RoomCanSave, v3RoomStorageNotice } from "../examples/v3-room/src/storage-notice.js";
import type { V3RoomHistoryStorageStatus } from "../packages/node/src/v3-room.js";

const READY: V3RoomHistoryStorageStatus = { state: "ready" };
const FULL: V3RoomHistoryStorageStatus = { state: "full", reason: "device-storage" };

function storage(status: V3RoomHistoryStorageStatus): {
	historyStorage(): V3RoomHistoryStorageStatus;
	onHistoryStorage(listener: (next: V3RoomHistoryStorageStatus) => void): () => void;
	set(next: V3RoomHistoryStorageStatus): void;
	readonly listeners: number;
} {
	const listeners = new Set<(next: V3RoomHistoryStorageStatus) => void>();
	return {
		historyStorage: (): V3RoomHistoryStorageStatus => status,
		onHistoryStorage: (listener): (() => void) => {
			listeners.add(listener);
			return (): void => void listeners.delete(listener);
		},
		set: (next): void => {
			status = next;
			for (const listener of [...listeners]) listener(next);
		},
		get listeners(): number {
			return listeners.size;
		},
	};
}

it("says who cannot save, this device first", () => {
	const host = (status: V3RoomHistoryStorageStatus): { creatorStorage(): V3RoomHistoryStorageStatus } => ({
		creatorStorage: () => status,
	});
	expect(v3RoomStorageNotice(undefined, host(FULL))).toBeUndefined();
	expect(v3RoomStorageNotice(storage(READY), host(READY))).toBeUndefined();
	expect(v3RoomStorageNotice(storage(READY), host(FULL))).toMatch(/^The room's host cannot save/u);
	expect(v3RoomStorageNotice(storage(FULL), host(FULL))).toMatch(/^This device cannot save/u);
	expect(v3RoomStorageNotice(storage(FULL), undefined, "Your text is kept.")).toContain("Your text is kept.");
});

it("waits until the device can save, or the page closes the room", async () => {
	const room = storage(FULL);
	const closed = new AbortController();
	const done = vi.fn();
	void v3RoomCanSave(room, closed.signal).then(done);
	await Promise.resolve();
	expect(done).not.toHaveBeenCalled();
	room.set(READY);
	await vi.waitFor(() => expect(done).toHaveBeenCalledTimes(1));
	await v3RoomCanSave(room, closed.signal);
	room.set(FULL);
	const waiting = v3RoomCanSave(room, closed.signal);
	closed.abort();
	await waiting;
	expect(room.listeners).toBe(0);
});

it("reads a refusal whose cause cannot be made a string", async () => {
	// As the live plane hands them on: a store's refusal record, without a prototype.
	const record = Object.freeze(Object.assign(Object.create(null) as object, { ok: false, kind: "substrate-failure" }));
	const refusal = new TypeError("v3 room issue failed", { cause: record });
	const operation = { action: "message", text: "kept" };
	for (const saving of [READY, FULL]) {
		const policy = createV3RoomRolloverPolicy({ role: "creator", budget: { movesPerAuthor: 7, idleMs: 60_000 } });
		policy.bind({ ...storage(saving), issue: () => Promise.reject(refusal), authority: () => undefined } as never);
		const refused = await policy.issue(operation).catch((error: unknown) => error);
		if (saving === READY) expect(refused).toBe(refusal);
		else {
			expect(refused).toBeInstanceOf(V3RoomStorageFull);
			expect(refused).toMatchObject({ where: "here", operation });
		}
		policy.close();
	}
});
