import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { V3RoomHistoryStorageStatus } from "../src/internal/creator-archive-keeper.js";
import { isPassingSaveFailure } from "../src/internal/save-fault.js";
import {
	createSaveRecovery,
	SAVE_RETRY_MS,
	SAVE_SETTLED_MS,
	V3RoomSavingFailed,
} from "../src/internal/save-recovery.js";

const sqlite = (errcode: number): Error =>
	Object.assign(new Error("sqlite"), { code: "ERR_SQLITE_ERROR", errcode, errstr: "sqlite" });
const full = (): Error => new Error("write failed", { cause: sqlite(13) });

describe("a failure of saving that can pass", () => {
	it.each<[string, unknown]>([
		["a full disk", sqlite(13)],
		["a browser quota", new DOMException("full", "QuotaExceededError")],
		["a full disk behind other errors", new AggregateError([new Error("a"), full()])],
		["a journal write that rolled back", new Error("refused", { cause: { ok: false, kind: "substrate-failure" } })],
		["a journal write that could not be read back", { ok: false, kind: "outcome-unknown" }],
		["a busy store", Object.assign(new Error("x"), { code: "ISSUANCE_SUBSTRATE_FAILURE", retryClass: "transient" })],
		["a commit that nobody could confirm", Object.assign(new Error("x"), { code: "ISSUANCE_OUTCOME_UNKNOWN" })],
		[
			"a commit interrupted by the database",
			Object.assign(new Error("x", { cause: sqlite(10) }), { code: "ISSUANCE_OUTCOME_UNKNOWN" }),
		],
	])("%s", (_name, error) => expect(isPassingSaveFailure(error)).toBe(true));

	it.each<[string, unknown]>([
		["a damaged database", sqlite(11)],
		["a damaged index", sqlite(11 | (3 << 8))],
		["a file that is no database", sqlite(26)],
		["a damaged database in the browser", Object.assign(new Error("x"), { resultCode: 11 })],
		[
			"a write that rolled back because the database is damaged",
			Object.assign(new Error("x"), { code: "ISSUANCE_SUBSTRATE_FAILURE", retryClass: "transient", cause: sqlite(11) }),
		],
		[
			"a signer that refused",
			Object.assign(new Error("x", { cause: new TypeError("no") }), { code: "ISSUANCE_OUTCOME_UNKNOWN" }),
		],
		["a poisoned journal", { ok: false, kind: "store-poisoned" }],
		["corrupt issuance", Object.assign(new Error("x"), { code: "ISSUANCE_RECOVERY_CORRUPT" })],
		[
			"a store's own bound",
			Object.assign(new Error("x"), { code: "ISSUANCE_SUBSTRATE_FAILURE", retryClass: "resource-exhausted" }),
		],
		["an unrelated failure", new TypeError("fork detected")],
		["nothing", undefined],
	])("not %s", (_name, error) => expect(isPassingSaveFailure(error)).toBe(false));
});

describe("the room's save recovery", () => {
	beforeEach(() => void vi.useFakeTimers());
	afterEach(() => void vi.useRealTimers());

	it("tries again with a bounded backoff, lets changes through once it went on, and then says so", async () => {
		let failing = true;
		const recover = vi.fn(() => (failing ? Promise.reject(full()) : Promise.resolve()));
		const recovery = createSaveRecovery(recover, () => undefined);
		const said: string[] = [];
		recovery.subscribe((status) => said.push(status.state));
		recovery.planeFailed(full());
		expect(recovery.status()).toEqual({ state: "full", reason: "device-storage" });
		expect(recovery.refusal()).toBeInstanceOf(V3RoomSavingFailed);
		for (const wait of [...SAVE_RETRY_MS, SAVE_RETRY_MS.at(-1) ?? 0]) {
			const before = recover.mock.calls.length;
			await vi.advanceTimersByTimeAsync(wait - 1);
			expect(recover).toHaveBeenCalledTimes(before);
			await vi.advanceTimersByTimeAsync(1);
			expect(recover).toHaveBeenCalledTimes(before + 1);
		}
		failing = false;
		await vi.advanceTimersByTimeAsync(SAVE_RETRY_MS.at(-1) ?? 0);
		expect(recovery.refusal()).toBeUndefined();
		expect(said).toEqual(["full"]);
		// The first change after it fails again: the room never said that it was ready.
		recovery.planeFailed(full());
		expect(recovery.refusal()).toBeDefined();
		await vi.advanceTimersByTimeAsync((SAVE_RETRY_MS.at(-1) ?? 0) + SAVE_SETTLED_MS);
		expect(said).toEqual(["full", "ready"]);
		recovery.close();
	});

	it("a recovery finishes the epoch step the stores held half done", async () => {
		const recovery = createSaveRecovery(
			() => Promise.resolve(),
			() => undefined
		);
		recovery.stepFailed(full());
		recovery.planeFailed(full());
		await vi.advanceTimersByTimeAsync((SAVE_RETRY_MS[0] ?? 0) + SAVE_SETTLED_MS);
		expect(recovery.status().state).toBe("ready");
		recovery.close();
	});

	it("lets changes through once the room rebuilt its plane by itself", async () => {
		const recover = vi.fn(() => Promise.resolve());
		const recovery = createSaveRecovery(recover, () => undefined);
		recovery.planeFailed(full());
		expect(recovery.refusal()).toBeDefined();
		recovery.planeRebuilt();
		expect(recovery.refusal()).toBeUndefined();
		await vi.advanceTimersByTimeAsync(SAVE_SETTLED_MS);
		expect(recovery.status().state).toBe("ready");
		expect(recover).not.toHaveBeenCalled();
		recovery.close();
	});

	it("stops at a failure that cannot pass, and does not say that it goes on", async () => {
		const recover = vi.fn(() => Promise.reject(new Error("write failed", { cause: sqlite(11) })));
		const recovery = createSaveRecovery(recover, () => undefined);
		recovery.planeFailed(full());
		await vi.advanceTimersByTimeAsync(60_000);
		expect(recover).toHaveBeenCalledTimes(1);
		expect(recovery.status()).toEqual({ state: "ready" });
		expect(recovery.refusal()).toBeUndefined();
		recovery.stepFailed(full());
		expect(recovery.status()).toEqual({ state: "ready" });
		recovery.close();
	});

	it("ends the room when going on fails for another reason than saving", async () => {
		vi.useFakeTimers();
		const damage = new Error("damaged");
		const end = vi.fn();
		const recovery = createSaveRecovery(() => Promise.reject(damage), end);
		recovery.planeFailed(full());
		await vi.runAllTimersAsync();
		expect(end.mock.calls).toEqual([[damage]]);
		expect(recovery.status().state).toBe("ready");
	});

	it("a room that is closed no longer says that it goes on", () => {
		const recovery = createSaveRecovery(
			() => Promise.resolve(),
			() => undefined
		);
		const said: V3RoomHistoryStorageStatus[] = [];
		recovery.subscribe((status) => said.push(status));
		recovery.planeFailed(full());
		recovery.close();
		expect(said.map(({ state }) => state)).toEqual(["full", "ready"]);
	});

	it("tries again when saving failed during the attempt, whatever the attempt then ended with", async () => {
		let failing = true;
		const recover = vi.fn(() => {
			if (!failing) return Promise.resolve();
			recovery.planeFailed(full());
			return Promise.reject(new TypeError("the plane is not available"));
		});
		const recovery = createSaveRecovery(recover, () => undefined);
		recovery.planeFailed(full());
		await vi.advanceTimersByTimeAsync(SAVE_RETRY_MS[0]);
		expect(recover).toHaveBeenCalledTimes(1);
		expect(recovery.status().state).toBe("full");
		failing = false;
		await vi.advanceTimersByTimeAsync(SAVE_RETRY_MS[1] + SAVE_SETTLED_MS);
		expect(recover).toHaveBeenCalledTimes(2);
		expect(recovery.status().state).toBe("ready");
		recovery.close();
	});

	it("an epoch step the archive could not take is over as soon as the archive says so", () => {
		let archive: V3RoomHistoryStorageStatus = { state: "full", reason: "device-storage" };
		let changed = (): void => undefined;
		const recovery = createSaveRecovery(
			() => Promise.resolve(),
			() => undefined
		);
		recovery.watchArchive({
			status: () => archive,
			subscribe: (listener) => {
				changed = (): void => listener(archive);
				return (): void => undefined;
			},
		});
		recovery.stepFailed(full());
		expect(recovery.status().state).toBe("full");
		archive = { state: "ready" };
		changed();
		expect(recovery.status().state).toBe("ready");
		recovery.close();
	});

	it("an epoch step that could not be saved is said until its owner's retry went through", () => {
		const recovery = createSaveRecovery(
			() => Promise.resolve(),
			() => undefined
		);
		recovery.stepFailed(new TypeError("not a failure of saving"));
		expect(recovery.status().state).toBe("ready");
		recovery.stepFailed(full());
		expect(recovery.status().state).toBe("full");
		expect(recovery.refusal(), "the step's owner refuses, not this").toBeUndefined();
		recovery.stepSucceeded();
		expect(recovery.status().state).toBe("ready");
		recovery.stepFailed(full());
		recovery.stepFailed(new TypeError("the chain is invalid"));
		expect(recovery.status().state, "it does not go on by itself then").toBe("ready");
		recovery.close();
	});
});
