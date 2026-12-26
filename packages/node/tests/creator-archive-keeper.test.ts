import type { ArchiveStorage } from "@ts-drp/storage";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

import {
	type ArchiveSegmentTransport,
	createCompositeArchiveSegmentTransport,
	decodeArchiveWireResponse,
	encodeArchiveWireResponse,
} from "../src/internal/archive-live-bridge.js";
import {
	ARCHIVE_TRIM_DELAY_MS,
	keepCreatorArchive,
	storageFullReason,
} from "../src/internal/creator-archive-keeper.js";

const DECLARATION = { artifacts: 1 } as unknown as Parameters<ArchiveStorage["reserveCapacity"]>[0];
const capacityError = (): Error => Object.assign(new Error("full"), { code: "ARCHIVE_CAPACITY" });

/** An archive that answers what the case says. */
function fakeArchive(): {
	archive: ArchiveStorage;
	reserve: ReturnType<typeof vi.fn>;
	trim: ReturnType<typeof vi.fn>;
	commit: ReturnType<typeof vi.fn>;
	close: ReturnType<typeof vi.fn>;
} {
	const reserve = vi.fn(() => Promise.resolve({}));
	const trim = vi.fn(() => Promise.resolve({ more: false }));
	const commit = vi.fn(() => Promise.resolve({}));
	const close = vi.fn(() => Promise.resolve());
	return {
		archive: { reserveCapacity: reserve, trim, commitPreparedAppend: commit, close } as unknown as ArchiveStorage,
		reserve,
		trim,
		commit,
		close,
	};
}
beforeEach(() => void vi.useFakeTimers());
afterEach(() => void vi.useRealTimers());

it("deletes after a close, not during it, and batch by batch", async () => {
	const { archive, trim } = fakeArchive();
	const keeper = keepCreatorArchive(archive);
	trim.mockResolvedValueOnce({ more: true }).mockResolvedValueOnce({ more: true });
	await keeper.store.commitPreparedAppend({} as never);
	await vi.advanceTimersByTimeAsync(ARCHIVE_TRIM_DELAY_MS - 1);
	expect(trim).not.toHaveBeenCalled();
	await vi.advanceTimersByTimeAsync(1_000);
	expect(trim).toHaveBeenCalledTimes(3);
	await keeper.store.close();
});

it("tries a deletion again that a reader or the disk refused", async () => {
	const { archive, trim } = fakeArchive();
	const keeper = keepCreatorArchive(archive);
	trim.mockRejectedValueOnce(Object.assign(new Error("busy"), { code: "ARCHIVE_BUSY" }));
	keeper.trimSoon();
	await vi.advanceTimersByTimeAsync(2 * ARCHIVE_TRIM_DELAY_MS);
	expect(trim).toHaveBeenCalledTimes(1);
	await vi.advanceTimersByTimeAsync(11 * ARCHIVE_TRIM_DELAY_MS);
	expect(trim).toHaveBeenCalledTimes(2);
	expect(keeper.status()).toEqual({ state: "ready" });
	await keeper.store.close();
});

it("says that the archive is full, keeps offering the refused reservation, and says when it is over", async () => {
	const { archive, reserve } = fakeArchive();
	const keeper = keepCreatorArchive(archive);
	const heard: unknown[] = [];
	keeper.subscribe((status) => heard.push(status));
	reserve.mockImplementation(() => Promise.reject(capacityError()));
	await expect(keeper.store.reserveCapacity(DECLARATION)).rejects.toMatchObject({ code: "ARCHIVE_CAPACITY" });
	expect(keeper.status()).toEqual({ state: "full", reason: "history-limit" });
	await vi.advanceTimersByTimeAsync(60_000);
	const probes = reserve.mock.calls.length;
	expect(probes).toBeGreaterThan(4);
	expect(probes).toBeLessThan(12);
	reserve.mockImplementation(() => Promise.resolve({}));
	await vi.advanceTimersByTimeAsync(10_000);
	expect(heard).toEqual([{ state: "full", reason: "history-limit" }, { state: "ready" }]);
	const calls = reserve.mock.calls.length;
	await vi.advanceTimersByTimeAsync(60_000);
	expect(reserve).toHaveBeenCalledTimes(calls);
	await keeper.store.close();
});

it("knows a full disk from the room's other stores too, and until when", async () => {
	const { archive, reserve } = fakeArchive();
	const keeper = keepCreatorArchive(archive);
	const quota = new Error("journal", { cause: new DOMException("no room", "QuotaExceededError") });
	const full = { state: "full", reason: "device-storage" };
	keeper.closeFailed(new Error("the network"));
	expect(keeper.status()).toEqual({ state: "ready" });
	// A close: only its own success ends it, however many messages could be reserved for meanwhile.
	keeper.closeFailed(quota);
	keeper.messageFailed(quota);
	await keeper.store.reserveCapacity(DECLARATION);
	await vi.advanceTimersByTimeAsync(60_000);
	expect(keeper.status()).toEqual(full);
	keeper.closeSucceeded();
	expect(keeper.status()).toEqual({ state: "ready" });
	// A message: nothing else would try again, so the last reservation is offered.
	reserve.mockClear();
	keeper.messageFailed(quota);
	expect(keeper.status()).toEqual(full);
	await vi.advanceTimersByTimeAsync(2_000);
	expect(reserve).toHaveBeenCalledWith(DECLARATION);
	expect(keeper.status()).toEqual({ state: "ready" });
	await keeper.store.close();
});

it("does nothing more once it is closed", async () => {
	const { archive, reserve, trim, close } = fakeArchive();
	const keeper = keepCreatorArchive(archive);
	reserve.mockImplementation(() => Promise.reject(new DOMException("no room", "QuotaExceededError")));
	await expect(keeper.store.reserveCapacity(DECLARATION)).rejects.toThrow();
	expect(keeper.status()).toEqual({ state: "full", reason: "device-storage" });
	keeper.trimSoon();
	await keeper.store.close();
	const calls = reserve.mock.calls.length;
	await vi.advanceTimersByTimeAsync(60_000);
	expect(reserve).toHaveBeenCalledTimes(calls);
	expect(trim).not.toHaveBeenCalled();
	expect(close).toHaveBeenCalledTimes(1);
});

it("finds the reason of a full storage under any wrapping, and only there", () => {
	expect(storageFullReason(new AggregateError([new Error("other"), new Error("x", { cause: capacityError() })]))).toBe(
		"history-limit"
	);
	expect(storageFullReason(new Error("x", { cause: new DOMException("", "QuotaExceededError") }))).toBe(
		"device-storage"
	);
	expect(storageFullReason(new Error("ARCHIVE_BUSY"))).toBeUndefined();
	const loop = new Error("loop");
	loop.cause = loop;
	expect(storageFullReason(loop)).toBeUndefined();
});

it("a segment deleted on purpose is reported as such over the wire and across several sources", async () => {
	const deleted = { status: "no-longer-kept", reason: "deleted" } as const;
	const wire = encodeArchiveWireResponse({ kind: "segment", requestId: "a".repeat(16), result: deleted });
	const prefix = wire.indexOf(0) + 1;
	expect(decodeArchiveWireResponse(wire.subarray(prefix))).toMatchObject({ kind: "segment", result: deleted });
	const source = (getSegment: ArchiveSegmentTransport["getSegment"]): ArchiveSegmentTransport => ({
		getManifest: () => Promise.resolve(null),
		getSegment,
	});
	const combined = createCompositeArchiveSegmentTransport({
		sources: [source(() => Promise.resolve(deleted)), source(() => Promise.reject(new Error("offline")))],
		limits: { maxSegmentBytes: 1, maxRecordsPerSegment: 1, chunkBytes: 1, maxChunks: 1, maxSegments: 1 },
	});
	expect(
		await combined.getSegment({
			objectId: "room",
			archiveRootDigest: "0".repeat(64),
			archiveIndexSize: 2,
			leafIndex: 0,
		})
	).toMatchObject({ status: "no-longer-kept" });
});
