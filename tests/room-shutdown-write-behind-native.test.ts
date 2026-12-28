import { storageFullReason } from "@ts-drp/node/v3-room";
import type { V3RoomStorageHost } from "@ts-drp/node/v3-room-host";
import { DatabaseSync } from "node:sqlite";
import { afterEach, expect, it } from "vitest";

import { expectedTargetObjectId } from "./fixtures/phase-3h/migration-rehearsal-fixture.js";
import { closeFixtures, heads, required, rooms } from "./fixtures/track-m/room-retention-fixture.js";
import { type HookPeer, readinessHoldRoom, stackHere } from "./fixtures/track-x/readiness-hold-room.js";
import { controlSaveTimer } from "./fixtures/track-x/save-timers.js";

afterEach(async () => {
	expect(await closeFixtures()).toEqual([]);
});

it.each(["genesis", "successor", "migration", "migration and cleanup"] as const)(
	"reports a failed final save after joining every room owner on %s",
	async (path) => {
		const fixture = await readinessHoldRoom({
			writers: 0,
			storageLayout: "room-database",
			parameters: { authorSequenceBlocks: 1 } as never,
			scheduledLull: false,
		});
		controlSaveTimer("scheduleWriteBehindFlush");
		const cleanup = new Error("source close failed");
		const gate: { wait?: Promise<void> } = {};
		let closingSource = false;
		let target: Awaited<HookPeer["session"]> | undefined;
		const source = await fixture.open(0, {
			onMigrationTarget: (session) => {
				target = session;
			},
			host: (host) => ({
				...host,
				openSealVote: async (name): ReturnType<V3RoomStorageHost["openSealVote"]> => {
					const vote = await host.openSealVote(name);
					if (name !== "peer-0") return vote;
					return {
						...vote,
						close: async (): Promise<void> => {
							closingSource = true;
							await gate.wait;
							await vote.close();
							if (path === "migration and cleanup") throw cleanup;
						},
					};
				},
			}),
		});
		const { room } = source;
		if (path === "successor") {
			expect(await room.sealEpoch()).toMatchObject({ ok: true });
			await room.adoptCreatorSuccessor();
		} else if (path !== "genesis") {
			const rehearsalNonce = new Uint8Array(32).fill(0x72);
			const targetCreatorInvite = await fixture.material(expectedTargetObjectId(fixture.objectId, rehearsalNonce));
			const rehearsal = await room.rehearseMigration({ rehearsalNonce, targetCreatorInvite });
			await room.activateMigration({
				exactCanonicalRecordBytes: rehearsal.exactCanonicalRecordBytes,
				recordVertexDigest: rehearsal.recordVertexDigest,
				targetCreatorInvite,
			});
			expect(target).toBeDefined();
		}
		const current = target ?? room;
		await current.issue({ action: "placeBlock", id: "saved", kind: "stone", x: 1, y: 1 });
		await required(current.flushWriteBehind)();
		await current.issue({ action: "placeBlock", id: "unsaved", kind: "stone", x: 2, y: 1 });
		const code = path === "successor" ? "EIO" : "ENOSPC";
		let attempts = 0;
		const original = DatabaseSync.prototype.exec;
		DatabaseSync.prototype.exec = function (sql: string): void {
			if (/^\s*COMMIT\b/iu.test(sql) && stackHere().includes("commitSingleAtomic")) {
				attempts++;
				throw Object.assign(new Error("private database path"), { code });
			}
			return original.call(this, sql);
		};
		let release!: () => void;
		gate.wait = new Promise<void>((resolve) => {
			release = resolve;
		});
		let settled = false;
		const closing = room.close();
		const outcome = closing.then(
			() => {
				settled = true;
			},
			(error: unknown) => {
				settled = true;
				return error;
			}
		);
		try {
			expect(room.close()).toBe(closing);
			await expect.poll(() => closingSource).toBe(true);
			expect(settled).toBe(false);
			expect(attempts).toBe(1);
		} finally {
			release();
			await outcome;
			DatabaseSync.prototype.exec = original;
			rooms.delete(room);
		}
		const failure = await outcome;
		await expect(room.close()).rejects.toBe(failure);
		if (path === "migration and cleanup") {
			expect(failure).toBeInstanceOf(AggregateError);
			expect((failure as AggregateError).errors).toEqual([expect.anything(), cleanup]);
		}
		const save = failure instanceof AggregateError ? failure.errors[0] : failure;
		expect(save).toMatchObject({ message: "v3 room could not confirm the final save" });
		expect(save).not.toHaveProperty("cause");
		expect(storageFullReason(save)).toBe(code === "ENOSPC" ? "device-storage" : undefined);
		await expect(current.issue({ action: "placeBlock", id: "closed", kind: "stone", x: 3, y: 1 })).rejects.toThrow();
		await source.floor.close();
		heads.delete(source.floor);
		const reopened = await fixture.open(0, { reopen: true });
		expect(reopened.room.projection().blocks.map(({ id }) => id)).toEqual(["saved"]);
		await reopened.room.issue({ action: "placeBlock", id: "after", kind: "stone", x: 4, y: 1 });
	},
	60_000
);
