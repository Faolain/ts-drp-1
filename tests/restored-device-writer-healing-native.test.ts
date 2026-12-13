/* eslint-disable @typescript-eslint/explicit-function-return-type -- Test helpers: inferred fixture shapes. */
import { decodeCanonical } from "@ts-drp/canonical";
import type { DurableIssuanceOutboxRecord } from "@ts-drp/issuance-store";
import { copyFileSync, mkdirSync, readdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import {
	type ChatSharesPeer,
	type ChatSharesRoom,
	chatSharesRoomFixture,
	closeChatSharesRooms,
	required,
} from "./fixtures/chat-membership-shares/room.js";
import { createShippingChatWindowGenesisStateBytes } from "../examples/chat/src/v3-chat-window.js";
import { V3RoomRestoredDeviceHealingError, V3RoomWriterLockHeldError } from "../examples/v3-room/src/index.js";

afterEach(async () => expect(await closeChatSharesRooms()).toEqual([]));

const AUTHOR_FENCE_ACTION = "$drp.author-fence.v1";

const message = (
	clientOperationId: string
): { action: string; clientOperationId: string; displayTimeMs: number; text: string } => ({
	action: "message",
	clientOperationId,
	displayTimeMs: 1_791_662_400_000,
	text: clientOperationId,
});

const hex = (bytes: Uint8Array): string => Buffer.from(bytes).toString("hex");

type DecodedPreimage = {
	epoch: number;
	authorSequence: number;
	operation?: Record<string, unknown>;
};

const preimageOf = (row: DurableIssuanceOutboxRecord): DecodedPreimage =>
	decodeCanonical(row.commit.envelope.canonicalPreimageBytes) as DecodedPreimage;

const messageIds = (peer: ChatSharesPeer): string[] =>
	peer.room.projection().messages.map((entry) => entry.clientOperationId);

/**
 * Installs a faithful in-process Web Locks (`navigator.locks`) manager supporting exclusive
 * `ifAvailable` and blocking locks across concurrent sessions in the same origin.
 * @param run
 */
function withMockNavigatorLocks<T>(run: () => Promise<T>): Promise<T> {
	const held = new Set<string>();
	const waiters = new Map<string, Array<() => void>>();
	const acquireBlocking = async (name: string): Promise<void> => {
		while (held.has(name)) {
			await new Promise<void>((resolve) => {
				const list = waiters.get(name) ?? [];
				list.push(resolve);
				waiters.set(name, list);
			});
		}
		held.add(name);
	};
	const release = (name: string): void => {
		held.delete(name);
		const next = waiters.get(name)?.shift();
		if (next !== undefined) next();
	};
	const mockLocks = {
		request: async (
			name: string,
			optionsOrCallback:
				| Readonly<{ ifAvailable?: boolean; mode?: "exclusive" | "shared" }>
				| ((lock: { name: string; mode: string } | null) => Promise<unknown>),
			maybeCallback?: (lock: { name: string; mode: string } | null) => Promise<unknown>
		): Promise<unknown> => {
			const options = typeof optionsOrCallback === "function" ? {} : optionsOrCallback;
			const callback = typeof optionsOrCallback === "function" ? optionsOrCallback : required(maybeCallback);
			if (options.ifAvailable === true) {
				if (held.has(name)) return callback(null);
				held.add(name);
				try {
					return await callback({ name, mode: options.mode ?? "exclusive" });
				} finally {
					release(name);
				}
			}
			await acquireBlocking(name);
			try {
				return await callback({ name, mode: options.mode ?? "exclusive" });
			} finally {
				release(name);
			}
		},
	};
	const hadNavigator = Object.prototype.hasOwnProperty.call(globalThis, "navigator");
	const originalNavigator = Object.getOwnPropertyDescriptor(globalThis, "navigator");
	const baseNavigator = (globalThis.navigator ?? {}) as Record<string, unknown>;
	Object.defineProperty(globalThis, "navigator", {
		configurable: true,
		writable: true,
		value: new Proxy(baseNavigator, {
			get(target, prop, receiver) {
				if (prop === "locks") return mockLocks;
				return Reflect.get(target, prop, receiver);
			},
		}),
	});
	return run().finally(() => {
		if (hadNavigator && originalNavigator !== undefined) {
			Object.defineProperty(globalThis, "navigator", originalNavigator);
		} else {
			Reflect.deleteProperty(globalThis, "navigator");
		}
	});
}

/**
 * Sets up a restored member device in epoch 0 (no snapshot frontier exists yet):
 * Bob opens & stops (backup taken), Device A issues `deviceAMessage` admitted by Creator in epoch 0,
 * Device A stops, and Device B restores from Bob's backup.
 * @param options
 * @param options.freshBackup
 */
async function setupEpoch0RestoredMember(options: { freshBackup?: boolean } = {}): Promise<{
	f: ChatSharesRoom;
	creator: ChatSharesPeer;
	member: ChatSharesPeer;
	admittedRows: readonly DurableIssuanceOutboxRecord[];
	admittedSequence: number;
	conflicting(): Promise<DurableIssuanceOutboxRecord[]>;
}> {
	const f = await chatSharesRoomFixture({
		members: ["genesis"],
		format: "window",
		genesisStateBytes: createShippingChatWindowGenesisStateBytes,
	});
	const creator = await f.open(0);
	const before = new Set(readdirSync(f.directory));

	let bobFiles: string[] = [];
	const backup = join(f.directory, "bob-backup");
	mkdirSync(backup);

	if (options.freshBackup !== true) {
		const initial = await f.open(1);
		await f.stop(initial);
		bobFiles = readdirSync(f.directory).filter((file) => !before.has(file) && file !== "bob-backup");
		expect(bobFiles.length).toBeGreaterThan(0);
		for (const file of bobFiles) copyFileSync(join(f.directory, file), join(backup, file));
	}

	const deviceA = await f.open(1, options.freshBackup === true ? {} : { reopen: true, promote: true });
	await deviceA.room.issue(message("bob-on-device-a"));
	const admittedRows = await f.issuedAfter(1, null);
	expect(admittedRows.length).toBeGreaterThan(0);
	expect(await creator.receive(admittedRows, 1)).toBe(true);
	await f.stop(deviceA);
	expect(creator.room.authority()?.epoch ?? 0).toBe(0);

	// Wipe Device A files and restore backup (or clean directory for a fresh epoch-0 restore).
	for (const file of readdirSync(f.directory).filter((name) => !before.has(name) && name !== "bob-backup")) {
		rmSync(join(f.directory, file));
	}
	for (const file of bobFiles) copyFileSync(join(backup, file), join(f.directory, file));

	const member = await f.open(
		1,
		options.freshBackup === true ? { currency: false } : { reopen: true, promote: true, currency: false }
	);
	const admittedBySeq = new Map(
		admittedRows.map((row) => [row.commit.authorSequence, hex(row.commit.envelope.digest)])
	);
	const admittedSequence = Math.max(...admittedRows.map((row) => row.commit.authorSequence));
	const conflicting = async (): Promise<DurableIssuanceOutboxRecord[]> =>
		(await f.issuedAfter(1, null)).filter((row) => {
			const original = admittedBySeq.get(row.commit.authorSequence);
			return original !== undefined && original !== hex(row.commit.envelope.digest);
		});

	return { f, creator, member, admittedRows, admittedSequence, conflicting };
}

/**
 * Sets up a behind-epoch restored member device (backup at epoch 0 with an undelivered move `m1`;
 * Device A advances through two creator closes to epoch 2; Device B restores from backup).
 */
async function setupBehindEpochRestoredMember(): Promise<{
	f: ChatSharesRoom;
	creator: ChatSharesPeer;
	member: ChatSharesPeer;
	admittedSequence: number;
	conflicting(): Promise<DurableIssuanceOutboxRecord[]>;
	successor(): Promise<
		NonNullable<Parameters<NonNullable<ChatSharesPeer["room"]["healRestoredDevice"]>>[0]>["successor"]
	>;
}> {
	const f = await chatSharesRoomFixture({
		members: ["genesis"],
		format: "window",
		genesisStateBytes: createShippingChatWindowGenesisStateBytes,
	});
	const creator = await f.open(0);
	const before = new Set(readdirSync(f.directory));
	let member = await f.open(1);
	await member.room.issue(message("m0"));
	expect(await creator.receive(await f.issuedAfter(1, null), 1)).toBe(true);
	// Undelivered move `m1` on backup (displaced once epoch 0 closes).
	await member.room.issue(message("m1"));
	await f.stop(member);

	const bobFiles = readdirSync(f.directory).filter((file) => !before.has(file));
	const backup = join(f.directory, "bob-backup");
	mkdirSync(backup);
	for (const file of bobFiles) copyFileSync(join(f.directory, file), join(backup, file));

	expect((await creator.room.sealEpoch()).ok).toBe(true);
	await creator.room.adoptCreatorSuccessor();

	const beforeSecondSession = new Set(readdirSync(f.directory));
	member = await f.open(1, { reopen: true, promote: true });
	await f.install(member);
	const rowsAfterEpoch1 = await f.issuedAfter(1, null);
	const epoch1Rows = rowsAfterEpoch1.filter((row) => preimageOf(row).epoch === 1);
	expect(epoch1Rows.length).toBeGreaterThan(0);
	expect(await creator.receive(epoch1Rows, 1)).toBe(true);
	await f.stop(member);
	const bobLaterFiles = readdirSync(f.directory).filter((file) => !beforeSecondSession.has(file));

	expect((await creator.room.sealEpoch()).ok).toBe(true);
	await creator.room.adoptCreatorSuccessor();
	expect(creator.room.authority()?.epoch).toBe(2);

	const admittedBySeq = new Map(
		rowsAfterEpoch1.map((row) => [row.commit.authorSequence, hex(row.commit.envelope.digest)])
	);
	const admittedSequence = Math.max(...epoch1Rows.map((row) => row.commit.authorSequence));

	// Restore Device B from pre-epoch-1 backup.
	for (const file of new Set([...bobFiles, ...bobLaterFiles])) rmSync(join(f.directory, file), { force: true });
	for (const file of bobFiles) copyFileSync(join(backup, file), join(f.directory, file));

	member = await f.open(1, { reopen: true, promote: true, currency: false });
	const conflicting = async (): Promise<DurableIssuanceOutboxRecord[]> =>
		(await f.issuedAfter(1, null)).filter((row) => {
			const original = admittedBySeq.get(row.commit.authorSequence);
			return original !== undefined && original !== hex(row.commit.envelope.digest);
		});
	const successor = async () => {
		const transfer = await f.successorDelivery(member.index);
		Reflect.set(member.networkNode, "createSnapshotChunkProtocolHost", () => transfer.port);
		const currency = creator.room.currencyStatement?.();
		return {
			offer: transfer.offer,
			peers: transfer.peers,
			...(currency === undefined ? {} : { currency }),
		};
	};

	return { f, creator, member, admittedSequence, conflicting, successor };
}

describe("Restored-device writer healing (admitted + 1, author fence, epoch-0 restore, dual-tab lock)", () => {
	it("epoch-0 restore via currencyStatement: fails closed by default, heals with author fence at admitted + 1, survives reload, and converges across seal", async () => {
		const { f, creator, member, admittedSequence, conflicting } = await setupEpoch0RestoredMember();

		// Default behavior MUST remain strictly fail-closed until explicit opt-in healing.
		expect(await member.room.confirmCurrent?.(required(creator.room.currencyStatement).call(creator.room))).toBe(
			"behind-frontier"
		);
		expect(member.room.localIssueCurrency?.()).toBe("not-yet-current");
		await expect(member.room.issue(message("bob-must-not-sign"))).rejects.toThrow(
			/V3_ROOM_NOT_YET_CURRENT: behind-frontier/u
		);
		expect(await conflicting()).toEqual([]);

		// Explicit opt-in healing: advances durable floor to admitted + 1 and issues author fence at admitted + 1.
		const healed = await required(member.room.healRestoredDevice).call(member.room, {
			currencyStatement: required(creator.room.currencyStatement).call(creator.room),
		});
		expect(healed.status).toBe("healed");
		if (healed.status !== "healed") throw new Error("expected healed result");
		expect(healed.epoch).toBe(0);
		expect(healed.admittedAuthorSequence).toBe(admittedSequence);
		expect(healed.fenceAuthorSequence).toBe(admittedSequence + 1);
		expect(healed.nextAuthorSequence).toBe(admittedSequence + 2);
		expect(healed.fenceDigest).toMatch(/^[0-9a-f]{64}$/u);
		expect(member.room.localIssueCurrency?.()).toBe("current");
		expect(await conflicting()).toEqual([]);

		// Verify the durably persisted author fence vertex at admitted + 1.
		const afterHealRows = await f.issuedAfter(1, null);
		const fenceRow = afterHealRows.find((row) => row.commit.authorSequence === admittedSequence + 1);
		expect(fenceRow).toBeDefined();
		expect(preimageOf(required(fenceRow)).operation).toEqual({
			action: AUTHOR_FENCE_ACTION,
			fenceSequence: admittedSequence + 1,
			version: 1,
		});

		// Crash/reload durability check right after healing: reopened device must replay cleanly
		// and NEVER regress back to <= admitted.
		await f.stop(member);
		const reopened = await f.open(1, { reopen: true, promote: true, currency: false });
		expect(await reopened.room.confirmCurrent?.(required(creator.room.currencyStatement).call(creator.room))).toBe(
			"current"
		);
		expect(reopened.room.localIssueCurrency?.()).toBe("current");

		// Next local write signs cleanly above the author fence at admitted + 1 and peers accept both.
		await reopened.room.issue(message("bob-after-heal"));
		const newRows = await f.issuedAfter(1, admittedSequence);
		expect(newRows.length).toBeGreaterThanOrEqual(2);
		expect(required(newRows[0]).commit.authorSequence).toBe(admittedSequence + 1);
		expect(preimageOf(required(newRows[0])).operation).toEqual({
			action: AUTHOR_FENCE_ACTION,
			fenceSequence: admittedSequence + 1,
			version: 1,
		});
		expect(newRows.every((row) => row.commit.authorSequence > admittedSequence)).toBe(true);
		expect(newRows.some((row) => preimageOf(row).operation?.clientOperationId === "bob-after-heal")).toBe(true);
		expect(await conflicting()).toEqual([]);
		expect(await creator.receive(newRows, 1)).toBe(true);
		expect(messageIds(creator)).toContain("bob-on-device-a");
		expect(messageIds(creator)).toContain("bob-after-heal");

		// Seal epoch 0 -> adopt epoch 1 -> healed device installs epoch 1 cleanly and continues writing.
		expect((await creator.room.sealEpoch()).ok).toBe(true);
		await creator.room.adoptCreatorSuccessor();
		await f.install(reopened);
		expect(reopened.room.authority()?.epoch).toBe(1);
		const lastEpoch0Seq = required(newRows.at(-1)).commit.authorSequence;
		await reopened.room.issue(message("bob-in-epoch-1"));
		const epoch1Rows = (await f.issuedAfter(1, lastEpoch0Seq)).filter((row) => preimageOf(row).epoch === 1);
		expect(epoch1Rows.length).toBeGreaterThan(0);
		expect(await creator.receive(epoch1Rows, 1)).toBe(true);
		expect(messageIds(creator)).toContain("bob-in-epoch-1");
		expect(await conflicting()).toEqual([]);
	}, 240_000);

	it("epoch-0 fresh restore observing peer-authenticated own vertex: closes the epoch-0 gap fail-closed and heals without a currency statement", async () => {
		const { f, creator, member, admittedRows, admittedSequence, conflicting } = await setupEpoch0RestoredMember({
			freshBackup: true,
		});

		// Deliver Device A's authenticated epoch-0 vertices to fresh Device B over peer ingress.
		expect(await member.receive(admittedRows, 0)).toBe(true);

		// Even though Device B opened fresh at epoch 0 (no snapshot frontier!), observing its own
		// Ed25519-verified vertex from peers immediately locks it down fail-closed.
		expect(member.room.localIssueCurrency?.()).toBe("not-yet-current");
		await expect(member.room.issue(message("bob-fresh-equivocate"))).rejects.toThrow(
			/V3_ROOM_NOT_YET_CURRENT: behind-frontier|V3_LOCAL_LINEAGE_BEHIND_FRONTIER/u
		);
		expect(await conflicting()).toEqual([]);

		// Explicit healing with ZERO arguments uses the peer-observed authenticated epoch-0 frontier!
		const healed = await required(member.room.healRestoredDevice).call(member.room);
		expect(healed.status).toBe("healed");
		if (healed.status !== "healed") throw new Error("expected healed result");
		expect(healed.epoch).toBe(0);
		expect(healed.previousNext).toBeLessThanOrEqual(admittedSequence);
		expect(healed.admittedAuthorSequence).toBe(admittedSequence);
		expect(healed.fenceAuthorSequence).toBe(admittedSequence + 1);
		expect(healed.nextAuthorSequence).toBe(admittedSequence + 2);

		await member.room.issue(message("bob-fresh-after-heal"));
		const newRows = await f.issuedAfter(1, admittedSequence);
		expect(newRows.length).toBeGreaterThanOrEqual(2);
		expect(required(newRows[0]).commit.authorSequence).toBe(admittedSequence + 1);
		expect(newRows.every((row) => row.commit.authorSequence > admittedSequence)).toBe(true);
		expect(newRows.some((row) => preimageOf(row).operation?.clientOperationId === "bob-fresh-after-heal")).toBe(true);
		expect(await creator.receive(newRows, 1)).toBe(true);
		expect(messageIds(creator)).toContain("bob-on-device-a");
		expect(messageIds(creator)).toContain("bob-fresh-after-heal");
		expect(await conflicting()).toEqual([]);

		// Reload after fresh-restore healing succeeds cleanly with zero regression.
		await f.stop(member);
		const reopened = await f.open(1, { reopen: true, promote: true, currency: false });
		expect(await reopened.room.confirmCurrent?.(required(creator.room.currencyStatement).call(creator.room))).toBe(
			"current"
		);
	}, 240_000);

	it("behind-epoch restore (epoch 0 backup vs epoch 2 room): refuses superseded-epoch heal without successor, then heals with successor + author fence and converges", async () => {
		const { f, creator, member, admittedSequence, conflicting, successor } = await setupBehindEpochRestoredMember();

		// Default install fails closed with V3_LOCAL_LINEAGE_BEHIND_FRONTIER and leaves epoch at 0.
		await expect(f.install(member)).rejects.toThrow(/V3_LOCAL_LINEAGE_BEHIND_FRONTIER/u);
		expect(member.room.authority()?.epoch ?? 0).toBe(0);
		expect(await conflicting()).toEqual([]);

		// Calling healRestoredDevice() on the superseded epoch 0 without catching up MUST refuse.
		await expect(required(member.room.healRestoredDevice).call(member.room)).rejects.toMatchObject({
			code: "V3_ROOM_RESTORED_DEVICE_HEALING_REFUSED",
			reason: "superseded-epoch",
		});
		expect(member.room.authority()?.epoch ?? 0).toBe(0);

		// Calling healRestoredDevice({ successor }) catches up to epoch 2, advances floor to admitted + 1,
		// issues the author fence at admitted + 1 on epoch 2, and unlocks local writes.
		const healed = await required(member.room.healRestoredDevice).call(member.room, {
			successor: await successor(),
		});
		expect(healed.status).toBe("healed");
		if (healed.status !== "healed") throw new Error("expected healed result");
		expect(healed.epoch).toBe(2);
		expect(healed.admittedAuthorSequence).toBe(admittedSequence);
		expect(healed.fenceAuthorSequence).toBe(admittedSequence + 1);
		expect(healed.nextAuthorSequence).toBe(admittedSequence + 2);
		expect(member.room.authority()?.epoch).toBe(2);
		expect(member.room.localIssueCurrency?.()).toBe("current");
		expect(await conflicting()).toEqual([]);

		// Next write signs cleanly at admitted + 2 in epoch 2 and Creator accepts both fence and move.
		await member.room.issue(message("bob-epoch2-after-heal"));
		const epoch2Rows = await f.issuedAfter(1, admittedSequence);
		expect(epoch2Rows.map((row) => row.commit.authorSequence)).toEqual([admittedSequence + 1, admittedSequence + 2]);
		expect(preimageOf(required(epoch2Rows[0])).operation).toEqual({
			action: AUTHOR_FENCE_ACTION,
			fenceSequence: admittedSequence + 1,
			version: 1,
		});
		expect(await creator.receive(epoch2Rows, 1)).toBe(true);
		expect(messageIds(creator)).toContain("bob-epoch2-after-heal");

		// Creator seals epoch 2 -> epoch 3; healed member installs epoch 3 and reopens cleanly.
		expect((await creator.room.sealEpoch()).ok).toBe(true);
		await creator.room.adoptCreatorSuccessor();
		await f.install(member);
		expect(member.room.authority()?.epoch).toBe(3);
		await f.stop(member);
		const reopened = await f.open(1, { reopen: true, promote: true });
		expect(reopened.room.authority()?.epoch).toBe(3);
		expect(await conflicting()).toEqual([]);
	}, 240_000);

	it("refuses invalid healing requests and safely no-ops when local lineage is already current", async () => {
		const f = await chatSharesRoomFixture({
			members: ["genesis", "late"],
			format: "window",
			genesisStateBytes: createShippingChatWindowGenesisStateBytes,
		});
		const creator = await f.open(0);
		const member = await f.open(1);
		const observer = await f.open(2, { receiveOnly: true }); // late joiner -> receive-only

		// Creator sessions use resumeAfterSupersession / storage retirement, never writer healing.
		await expect(required(creator.room.healRestoredDevice).call(creator.room)).rejects.toMatchObject({
			code: "V3_ROOM_RESTORED_DEVICE_HEALING_REFUSED",
			reason: "creator-unsupported",
		});

		// Receive-only sessions refuse cleanly.
		await expect(required(observer.room.healRestoredDevice).call(observer.room)).rejects.toMatchObject({
			code: "V3_ROOM_RESTORED_DEVICE_HEALING_REFUSED",
			reason: "receive-only",
		});

		// No authenticated frontier observed -> refuses unauthenticated-frontier.
		await expect(required(member.room.healRestoredDevice).call(member.room)).rejects.toMatchObject({
			code: "V3_ROOM_RESTORED_DEVICE_HEALING_REFUSED",
			reason: "unauthenticated-frontier",
		});

		// Mismatched objectId or anchorDigest -> refuses inconsistent-frontier.
		const validStatement = required(creator.room.currencyStatement).call(creator.room);
		await expect(
			required(member.room.healRestoredDevice).call(member.room, {
				currencyStatement: { ...validStatement, objectId: "wrong-object-id" },
			})
		).rejects.toMatchObject({
			code: "V3_ROOM_RESTORED_DEVICE_HEALING_REFUSED",
			reason: "inconsistent-frontier",
		});
		await expect(
			required(member.room.healRestoredDevice).call(member.room, {
				currencyStatement: { ...validStatement, anchorDigest: "0".repeat(64) },
			})
		).rejects.toMatchObject({
			code: "V3_ROOM_RESTORED_DEVICE_HEALING_REFUSED",
			reason: "inconsistent-frontier",
		});

		// Current device (localNext > admitted) -> safe no-op without signing or mutating storage.
		await member.room.issue(message("bob-current"));
		const rowsBefore = await f.issuedAfter(1, null);
		expect(await creator.receive(rowsBefore, 1)).toBe(true);
		const result = await required(member.room.healRestoredDevice).call(member.room, {
			currencyStatement: required(creator.room.currencyStatement).call(creator.room),
		});
		expect(result.status).toBe("already-current");
		expect((await f.issuedAfter(1, null)).length).toBe(rowsBefore.length);
		expect(V3RoomRestoredDeviceHealingError).toBeTypeOf("function");
	}, 240_000);

	it("dual-tab browser creator & writer Web Lock: fails closed on same-author second tab at epoch 0, allows distinct authors and receive-only tabs, and releases on close", async () => {
		await withMockNavigatorLocks(async () => {
			const f = await chatSharesRoomFixture({
				members: ["genesis", "late"],
				format: "window",
				genesisStateBytes: createShippingChatWindowGenesisStateBytes,
				storage: "browser-room",
			});

			// Tab 1 opens Creator at epoch 0 and holds the exclusive per-(objectId, creatorAuthor) Web Lock.
			const creatorTab1 = await f.open(0);
			expect(creatorTab1.room.authority()?.epoch ?? 0).toBe(0);

			// Tab 2 attempts to open the SAME creator simultaneously -> MUST fail closed immediately!
			await expect(f.open(0, { reopen: true })).rejects.toMatchObject({
				code: "V3_ROOM_WRITER_LOCK_HELD",
				name: "V3RoomWriterLockHeldError",
			});
			expect(V3RoomWriterLockHeldError).toBeTypeOf("function");

			// A distinct author (Member Bob) opens concurrently in Tab 2 WITHOUT conflict.
			const memberTab2 = await f.open(1);
			// A second concurrent Tab for the SAME member author ALSO fails closed!
			await expect(f.open(1, { reopen: true, promote: true })).rejects.toMatchObject({
				code: "V3_ROOM_WRITER_LOCK_HELD",
			});

			// A receive-only observer tab opens concurrently WITHOUT requiring a writer lock.
			const observerTab3 = await f.open(2, { receiveOnly: true });
			expect(observerTab3.room.authority()?.epoch ?? 0).toBe(0);

			// Closing Creator Tab 1 releases the exclusive Web Lock cleanly so Creator Tab 2 can open.
			await f.stop(creatorTab1);
			const creatorTab2 = await f.open(0, { reopen: true });
			await creatorTab2.room.issue(message("creator-after-handover"));
			expect(messageIds(creatorTab2)).toContain("creator-after-handover");

			await f.stop(memberTab2);
			await f.stop(observerTab3);
			await f.stop(creatorTab2);
		});
	}, 240_000);
});
