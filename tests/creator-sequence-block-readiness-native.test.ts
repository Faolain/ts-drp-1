import { afterEach, expect, it } from "vitest";

import { closeFixtures, required } from "./fixtures/track-m/room-retention-fixture.js";
import { readinessHoldRoom } from "./fixtures/track-x/readiness-hold-room.js";
import { owedGapOnDisk } from "./fixtures/track-x/save-timers.js";

afterEach(async () => {
	Reflect.deleteProperty(globalThis, "__warmProofEvent");
	expect(await closeFixtures()).toEqual([]);
});

it("refreshes creator readiness from a signed fence inside a live reservation", async () => {
	const parameters = { authorSequenceBlocks: 1, maxEpochVertices: 8192 } as const;
	const fixture = await readinessHoldRoom({ parameters, storageLayout: "room-database", scheduledLull: false });
	const { room } = await fixture.open(0);
	const own = {
		author: required(fixture.identities[0]).author,
		directory: fixture.directory,
		layout: "room-database" as const,
		objectId: fixture.objectId,
		peer: 0,
	};
	const events: Readonly<Record<string, unknown>>[] = [];
	Reflect.set(globalThis, "__warmProofEvent", (event: Readonly<Record<string, unknown>>) => events.push(event));
	await room.issue({ action: "placeBlock", id: "before", kind: "stone", x: 1, y: 0 });
	expect(await room.sealEpoch()).toMatchObject({ ok: true });
	const { from, to } = owedGapOnDisk(own);
	expect(from).toBeLessThan(to);
	events.length = 0;
	await room.adoptCreatorSuccessor();
	expect(owedGapOnDisk(own)).toEqual({ from: from + 1, to });
	expect(events.filter(({ kind }) => kind === "closed-maintenance-acquisition-start").map((e) => e.purpose)).toEqual([
		"adoption-fence",
	]);
	expect(events).toContainEqual(
		expect.objectContaining({
			kind: "ordinary-readiness-source-refresh",
			epoch: 1,
			outcome: "joined-refresh-delivery",
			hintPresent: true,
		})
	);
	expect(events).toContainEqual(
		expect.objectContaining({ kind: "ordinary-boundary-readiness", epoch: 1, prepared: true })
	);
	await room.issue({ action: "placeBlock", id: "after", kind: "stone", x: 2, y: 0 });
	expect(
		room
			.projection()
			.blocks.map((block) => block.id)
			.sort()
	).toEqual(["after", "before"]);
}, 60_000);
