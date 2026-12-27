import { afterEach, expect, it } from "vitest";

import { closeFixtures } from "./fixtures/track-m/room-retention-fixture.js";
import { readinessHoldRoom } from "./fixtures/track-x/readiness-hold-room.js";

// A failed publication is reported by its kind ("store-failed"). The error that caused it comes along, so that a
// page that could not open its room says why.
afterEach(async () => {
	expect(await closeFixtures(), "native admitted work and owners join").toEqual([]);
});

it("a refused native read is the cause of the publication failure", async () => {
	const fixture = await readinessHoldRoom();
	let refuse = false;
	const creator = await fixture.open(0, {
		floor: {
			beforeReserve: () => {
				if (refuse) throw new Error("the account store is locked");
			},
		},
	});
	await creator.room.issue({ action: "placeBlock", id: "one", kind: "stone", x: 1, y: 1 });
	refuse = true;
	const failure = await creator.republish().then(
		() => undefined,
		(error: unknown) => error as Error
	);
	refuse = false;
	expect(failure?.message).toContain("store-failed");
	expect(String(failure?.cause)).toContain("the account store is locked");
	await creator.republish();
}, 60_000);
