import { afterEach, expect, it } from "vitest";

import { expectedTargetObjectId } from "./fixtures/phase-3h/migration-rehearsal-fixture.js";
import { closeFixtures } from "./fixtures/track-m/room-retention-fixture.js";
import { readinessHoldRoom } from "./fixtures/track-x/readiness-hold-room.js";

// A room moves to a new room, and the new room rolls over several times. With one database per room, every
// part of the new room must live in that room's database: the retirement of closed epochs acts for all of them
// in one transaction, and refuses a part of another database (RETENTION_FOREIGN_OWNER).

afterEach(async () => {
	expect(await closeFixtures()).toEqual([]);
});

it.each(["room-database", "legacy-six-store"] as const)(
	"a moved room retires its closed epochs (%s)",
	async (storageLayout) => {
		const fixture = await readinessHoldRoom({ storageLayout });
		const source = await fixture.open(0);
		await source.room.issue({ action: "placeBlock", id: "before", kind: "stone", x: 1, y: 1 });
		const nonce = new Uint8Array(32).fill(0x72);
		const invite = await fixture.material(expectedTargetObjectId(fixture.objectId, nonce));
		const rehearsal = await source.room.rehearseMigration({ rehearsalNonce: nonce, targetCreatorInvite: invite });
		await source.room.activateMigration({
			exactCanonicalRecordBytes: rehearsal.exactCanonicalRecordBytes,
			recordVertexDigest: rehearsal.recordVertexDigest,
			targetCreatorInvite: invite,
		});
		await fixture.stop(source);
		const creator = await fixture.open(0, { reopen: true });
		const outcomes: unknown[] = [];
		for (let epoch = 0; epoch < 6; epoch++) {
			await creator.room.issue({ action: "placeBlock", id: `epoch-${epoch}`, kind: "stone", x: epoch, y: 2 });
			expect(await creator.room.sealEpoch()).toMatchObject({ ok: true });
			await creator.room.adoptCreatorSuccessor();
			outcomes.push(await creator.room.maintainRecoveryPool());
		}
		expect(outcomes.at(-1)).toMatchObject({ kind: "maintained" });
		expect(creator.room.authority()).toMatchObject({ epoch: 6 });
	},
	240_000
);
