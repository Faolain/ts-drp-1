import { DatabaseSync } from "node:sqlite";
import { afterEach, expect, it, onTestFinished } from "vitest";

import { expectedTargetObjectId } from "./fixtures/phase-3h/migration-rehearsal-fixture.js";
import { closeFixtures, required } from "./fixtures/track-m/room-retention-fixture.js";
import { type HookPeer, readinessHoldRoom } from "./fixtures/track-x/readiness-hold-room.js";
import { controlSaveTimer } from "./fixtures/track-x/save-timers.js";
import type { V3RoomMovesUnsaved } from "../packages/node/src/v3-room.js";

// A write-behind move returns before it is saved. When that save fails for a reason the room does not retry, the room
// admits nothing more, and the application must hear which returned moves are affected (onMovesUnsaved). Before, the
// timer swallowed the failure: the player learned of it at the next move, without the affected ones.

// Set by a test whose store still refuses when its room closes.
let finalSaveFails = false;
afterEach(async () => {
	const failures = await closeFixtures();
	const expected = finalSaveFails
		? [expect.objectContaining({ message: "v3 room could not confirm the final save" })]
		: [];
	finalSaveFails = false;
	expect(failures, "native admitted work and owners join").toEqual(expected);
});

const block = (ordinal: number): Readonly<Record<string, unknown>> =>
	Object.freeze({ action: "placeBlock", id: `blk-${ordinal}`, kind: "stone", x: ordinal, y: 0 });

/**
 * Refuses every database commit until the test ends or restores it.
 * @param code - The error code of the refusal.
 * @returns The number of refused commits, and the restore.
 */
function refuseCommits(code: string): Readonly<{ refused(): number; restore(): void }> {
	const original = DatabaseSync.prototype.exec;
	let refused = 0;
	DatabaseSync.prototype.exec = function (sql: string): void {
		if (/^\s*COMMIT\b/iu.test(sql)) {
			refused += 1;
			throw Object.assign(new Error(`refused: ${code}`), { code });
		}
		return original.call(this, sql);
	};
	const restore = (): void => {
		DatabaseSync.prototype.exec = original;
	};
	onTestFinished(restore);
	return { refused: () => refused, restore };
}

async function room(
	storageLayout: "legacy-six-store" | "room-database",
	hook: (failure: V3RoomMovesUnsaved) => void | Promise<void>,
	profileId?: "creator-trusted-v1",
	sign?: NonNullable<Parameters<Awaited<ReturnType<typeof readinessHoldRoom>>["open"]>[1]>["sign"]
): Promise<{
	readonly fixture: Awaited<ReturnType<typeof readinessHoldRoom>>;
	moved(): Awaited<HookPeer["session"]>;
	readonly peer: HookPeer;
	readonly timer: ReturnType<typeof controlSaveTimer>;
}> {
	const fixture = await readinessHoldRoom({
		writers: 1,
		storageLayout,
		...(profileId === undefined ? {} : { profileId }),
		parameters: { authorSequenceBlocks: 1 } as never,
		// Without the incremental fold, every projection runs this one, which refuses one kind of block.
		wrapApplication: ({ foldAcceptedOperations: _fold, ...zone }) => ({
			...zone,
			projectAcceptedOperations: (input): ReturnType<typeof zone.projectAcceptedOperations> => {
				if (input.currentEpochOperations.some(({ operation }) => operation.kind === "refused-by-projection"))
					throw new TypeError("refused by the projection");
				return zone.projectAcceptedOperations(input);
			},
		}),
	});
	const timer = controlSaveTimer("scheduleWriteBehindFlush");
	let target: Awaited<HookPeer["session"]> | undefined;
	const peer = await fixture.open(profileId === undefined ? 0 : 1, {
		onMovesUnsaved: hook,
		...(sign === undefined ? {} : { sign }),
		onMigrationTarget: (session) => {
			target = session;
		},
	});
	return { fixture, peer, moved: () => required(target), timer };
}

it.each(["legacy-six-store", "room-database"] as const)(
	"tells the application which returned moves the failed background save affects, once (%s)",
	async (layout) => {
		const failures: V3RoomMovesUnsaved[] = [];
		const { peer, timer } = await room(layout, (failure) => {
			failures.push(failure);
			throw new Error("a failing listener");
		});
		await peer.room.issue(block(1));
		await peer.room.issue(block(2));
		const commits = refuseCommits("EIO");
		timer.expire();
		await expect.poll(() => failures.length, { timeout: 5_000 }).toBe(1);
		expect(commits.refused()).toBeGreaterThan(0);
		expect(failures[0]).toMatchObject({
			name: "V3RoomMovesUnsaved",
			operations: [block(1), block(2)],
			epoch: 0,
			reason: "save-failed",
			cause: expect.objectContaining({ message: expect.any(String) }),
		});
		// The refusal of a later move does not repeat the earlier ones, and settles at once.
		await expect(peer.room.issue(block(3))).rejects.toThrow(/halted/u);
		await expect(peer.room.flushWriteBehind?.()).rejects.toThrow();
		expect(failures).toHaveLength(1);
		// The listener's own failure changed nothing: the same rows still save once the store works.
		commits.restore();
		if (layout === "room-database") await peer.room.flushWriteBehind?.();
	},
	60_000
);

it("keeps a full device's own signal and retry, without calling its moves unsaved", async () => {
	const failures: V3RoomMovesUnsaved[] = [];
	const { peer, timer } = await room("room-database", (failure) => void failures.push(failure));
	await peer.room.issue(block(1));
	const commits = refuseCommits("ENOSPC");
	timer.expire();
	await expect.poll(() => peer.room.historyStorage?.().state).toBe("full");
	commits.restore();
	timer.expire();
	await expect.poll(() => peer.room.historyStorage?.().state).toBe("ready");
	await peer.room.issue(block(2));
	expect(failures).toEqual([]);
});

it.each([
	["legacy-six-store", "EIO"],
	["room-database", "EIO"],
	["room-database", "ENOSPC"],
] as const)(
	"reports the earlier moves that a member's important action leaves unsaved when its save is refused (%s, %s)",
	async (layout, code) => {
		const failures: V3RoomMovesUnsaved[] = [];
		// Without settlement, a member's important action saves the earlier moves in its own transaction.
		const { fixture, peer } = await room(layout, (failure) => void failures.push(failure), "creator-trusted-v1");
		await peer.room.issue(block(1));
		await peer.room.issue(block(2));
		// The separate stores do not keep the rows for the final save, so only this report names them.
		finalSaveFails = layout === "room-database";
		refuseCommits(code);
		await expect(peer.room.issue(fixture.application.bootstrapOperation)).rejects.toThrow();
		await expect.poll(() => failures.length).toBe(1);
		expect(failures[0]).toMatchObject({
			operations: [block(1), block(2)],
			reason: code === "ENOSPC" ? "device-storage" : "save-failed",
		});
	}
);

it("reports for the room this one moved to", async () => {
	const failures: V3RoomMovesUnsaved[] = [];
	const { fixture, peer, moved, timer } = await room("room-database", (failure) => void failures.push(failure));
	const rehearsalNonce = new Uint8Array(32).fill(0x73);
	const targetCreatorInvite = await fixture.material(expectedTargetObjectId(fixture.objectId, rehearsalNonce));
	const rehearsal = await peer.room.rehearseMigration({ rehearsalNonce, targetCreatorInvite });
	await peer.room.activateMigration({
		exactCanonicalRecordBytes: rehearsal.exactCanonicalRecordBytes,
		recordVertexDigest: rehearsal.recordVertexDigest,
		targetCreatorInvite,
	});
	await moved().issue(block(7));
	finalSaveFails = true;
	refuseCommits("EIO");
	timer.expire();
	await expect.poll(() => failures.length).toBe(1);
	expect(failures[0]?.operations).toEqual([block(7)]);
}, 60_000);

it("reports a full device's moves when a failed signature ends the retry", async () => {
	const failures: V3RoomMovesUnsaved[] = [];
	let hold = false;
	let fail: ((error: Error) => void) | undefined;
	const { peer, timer } = await room(
		"room-database",
		(failure) => void failures.push(failure),
		undefined,
		(digest, _request, genuine) => (hold ? new Promise((_resolve, reject) => (fail = reject)) : genuine(digest))
	);
	await peer.room.issue(block(1));
	hold = true;
	const second = peer.room.issue(block(2)).catch((error: unknown) => error);
	await expect.poll(() => fail).toBeDefined();
	refuseCommits("ENOSPC");
	timer.expire();
	await expect.poll(() => peer.room.historyStorage?.().state).toBe("full");
	expect(failures).toEqual([]);
	required(fail)(new Error("the signer failed"));
	expect(await second).toBeInstanceOf(Error);
	finalSaveFails = true;
	timer.expire();
	await expect.poll(() => failures.length).toBe(1);
	expect(failures[0]).toMatchObject({ operations: [block(1)], reason: "device-storage" });
});

it.each(["EIO", "ENOSPC"])("names the moves of a failed final save too, which close() rejects (%s)", async (code) => {
	const failures: V3RoomMovesUnsaved[] = [];
	const { peer } = await room("room-database", (failure) => void failures.push(failure));
	await peer.room.issue(block(1));
	finalSaveFails = true;
	refuseCommits(code);
	await expect(peer.room.close()).rejects.toThrow(/final save/u);
	expect(failures.map(({ operations }) => operations)).toEqual([[block(1)]]);
});

it("names the earlier moves when the room closes during an important action whose save is refused", async () => {
	const failures: V3RoomMovesUnsaved[] = [];
	const { fixture, peer } = await room(
		"legacy-six-store",
		(failure) => void failures.push(failure),
		"creator-trusted-v1"
	);
	await peer.room.issue(block(1));
	finalSaveFails = true;
	refuseCommits("EIO");
	const issued = peer.room.issue(fixture.application.bootstrapOperation).catch((error: unknown) => error);
	await expect(peer.room.close()).rejects.toThrow(/final save/u);
	expect(await issued).toBeInstanceOf(Error);
	expect(failures.map(({ operations }) => operations)).toEqual([[block(1)]]);
});

it("does not name a move whose own issue() the projection refused", async () => {
	const failures: V3RoomMovesUnsaved[] = [];
	const { peer, timer } = await room("room-database", (failure) => void failures.push(failure));
	await peer.room.issue(block(1));
	await expect(peer.room.issue({ ...block(2), kind: "refused-by-projection" })).rejects.toThrow(/projection/u);
	finalSaveFails = true;
	refuseCommits("EIO");
	timer.expire();
	await expect.poll(() => failures.length).toBe(1);
	expect(failures[0]?.operations).toEqual([block(1)]);
});
