import { decodeCanonical } from "@ts-drp/canonical";
import { storageFullReason } from "@ts-drp/node/v3-room";
import { DatabaseSync } from "node:sqlite";
import { afterEach, expect, it } from "vitest";

import { closeFixtures } from "./fixtures/track-m/room-retention-fixture.js";
import { readinessHoldRoom, stackHere } from "./fixtures/track-x/readiness-hold-room.js";
import { controlSaveTimer } from "./fixtures/track-x/save-timers.js";
import { linkSuccessorProtocol } from "./fixtures/track-x/successor-link.js";

interface SignedRow {
	readonly epoch: number;
	readonly operation: { readonly action: string };
}

afterEach(async () => {
	expect(await closeFixtures()).toEqual([]);
});

it.each(["available", "full"] as const)(
	"keeps a writer's unsaved move through install recovery with storage %s",
	async (storage) => {
		const fixture = await readinessHoldRoom({
			storageLayout: "room-database",
			parameters: { authorSequenceBlocks: 1 } as never,
			scheduledLull: false,
		});
		controlSaveTimer("scheduleWriteBehindFlush");
		const creator = await fixture.open(0);
		const writer = await fixture.open(1);
		linkSuccessorProtocol(creator, writer, { joinHandlersOnClose: true });
		expect(await creator.room.sealEpoch()).toMatchObject({ ok: true });
		await creator.room.adoptCreatorSuccessor();
		const offer = await creator.room.exportCreatorSuccessor();
		const peers = [creator.networkNode.peerId];
		// Fail before the receive takes a retention hold. A retry must rebuild the writer,
		// which can still accept a move on its original plane in the meantime.
		await expect(
			writer.room.installCreatorSuccessor({ offer: { ...offer, exactCanonicalCommitQcBytes: Uint8Array.of(1) }, peers })
		).rejects.toThrow(/signed adjacency/u);
		await writer.room.issue({ action: "placeBlock", id: "between", kind: "stone", x: 1, y: 1 });
		expect(writer.room.projection().blocks.map(({ id }) => id)).toEqual(["between"]);
		if (storage === "full") {
			const original = DatabaseSync.prototype.exec;
			DatabaseSync.prototype.exec = function (sql: string): void {
				// The external floor opens a read transaction before the save.
				if (/^\s*COMMIT\b/iu.test(sql) && stackHere().includes("commitSingleAtomic"))
					throw Object.assign(new Error("private database path"), { code: "ENOSPC" });
				return original.call(this, sql);
			};
			try {
				const failure = await writer.room.installCreatorSuccessor({ offer, peers }).catch((error: unknown) => error);
				expect(storageFullReason(failure)).toBe("device-storage");
				expect(failure).toMatchObject({
					name: "QuotaExceededError",
					message: "v3 room recovery could not save pending changes",
				});
				expect(failure).not.toHaveProperty("cause");
				expect(writer.room.projection().blocks.map(({ id }) => id)).toEqual(["between"]);
			} finally {
				DatabaseSync.prototype.exec = original;
			}
		}
		await writer.room.installCreatorSuccessor({ offer, peers });
		expect(writer.room.authority()).toEqual(creator.room.authority());
		expect(writer.room.projection().blocks.map(({ id }) => id)).toEqual(["between"]);
		await writer.room.installCreatorSuccessor({ offer, peers });
		await fixture.stop(writer);
		// A second installation must not issue another replacement, even if the
		// application would display two writes at the same coordinates as one.
		const moves = (await fixture.publishedAfter(1, null))
			.map(({ commit }) => decodeCanonical(commit.envelope.canonicalPreimageBytes) as SignedRow)
			.filter(({ operation }) => operation.action === "placeBlock");
		expect(moves.map(({ epoch }) => epoch)).toEqual([0, 1]);
		const reopened = await fixture.open(1, { reopen: true });
		expect(reopened.room.projection().blocks.map(({ id }) => id)).toEqual(["between"]);
	},
	60_000
);
