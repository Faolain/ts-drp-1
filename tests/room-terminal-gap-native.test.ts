import { afterEach, expect, it } from "vitest";

import { expectedTargetObjectId } from "./fixtures/phase-3h/migration-rehearsal-fixture.js";
import { closeFixtures } from "./fixtures/track-m/room-retention-fixture.js";
import { readinessHoldRoom } from "./fixtures/track-x/readiness-hold-room.js";

afterEach(async () => {
	expect(await closeFixtures()).toEqual([]);
});

it("never appends an author gap after a terminal migration activation", async () => {
	const fixture = await readinessHoldRoom({
		writers: 0,
		storageLayout: "room-database",
		parameters: { authorSequenceBlocks: 1 } as never,
	});
	const source = await fixture.open(0);
	await source.room.issue({ action: "placeBlock", id: "source", kind: "stone", x: 1, y: 1 });
	const rehearsalNonce = new Uint8Array(32).fill(0x72);
	const target = expectedTargetObjectId(fixture.objectId, rehearsalNonce);
	const targetCreatorInvite = await fixture.material(target);
	const rehearsal = await source.room.rehearseMigration({ rehearsalNonce, targetCreatorInvite });
	await source.room.activateMigration({
		exactCanonicalRecordBytes: rehearsal.exactCanonicalRecordBytes,
		recordVertexDigest: rehearsal.recordVertexDigest,
		targetCreatorInvite,
	});
	await fixture.stop(source);
	const finalRows = await fixture.publishedAfter(0, null);
	const reopened = await fixture.open(0, { reopen: true });
	expect(reopened.room.objectId).toBe(target);
	expect(reopened.room.projection().blocks.map(({ id }) => id)).toEqual(["source"]);
	await reopened.room.issue({ action: "placeBlock", id: "target", kind: "stone", x: 2, y: 1 });
	await fixture.stop(reopened);
	expect(await fixture.publishedAfter(0, null)).toEqual(finalRows);
	const again = await fixture.open(0, { reopen: true });
	expect(again.room.objectId).toBe(target);
	expect(
		again.room
			.projection()
			.blocks.map(({ id }) => id)
			.sort()
	).toEqual(["source", "target"]);
}, 60_000);
