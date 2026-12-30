import type { V3PlaneHandle } from "@ts-drp/node/v3-live";
import { afterEach, expect, it, vi } from "vitest";

import { creatorDeliveryRoom } from "./fixtures/track-aa/creator-delivery-room.js";
import { closeFixtures, required } from "./fixtures/track-m/room-retention-fixture.js";
import { readinessHoldRoom } from "./fixtures/track-x/readiness-hold-room.js";
import { linkSuccessorProtocol } from "./fixtures/track-x/successor-link.js";
import * as activation from "../packages/node/src/creator-adoption-activate.js";
import * as successor from "../packages/node/src/internal/creator-successor-live.js";

afterEach(async () => {
	vi.restoreAllMocks();
	expect(await closeFixtures()).toEqual([]);
});

it.each(["retained reads", "close binding"] as const)(
	"releases the activated plane on failure during %s and reopens the committed head",
	async (boundary) => {
		const failure = new Error(`unavailable ${boundary}`);
		let failRebind = false;
		const fixture = await creatorDeliveryRoom({
			profile: "settlement",
			writers: 0,
			sessionOptions: {
				recoveryPoolScheduledLull: false,
				rollbackMaintenance: {
					get minMirrorReceipts(): number {
						if (failRebind) throw failure;
						return 0;
					},
					observe: () => Promise.reject(new Error("unexpected rollback observation")),
					markReleased: () => Promise.reject(new Error("unexpected rollback release")),
				},
			},
		});
		const creator = await fixture.open(0);
		await creator.room.issue({ action: "placeBlock", id: "before", kind: "stone", x: 1, y: 1 });
		const migration = required(fixture.application.migration);
		const before = migration.canonicalStateBytes(creator.room.projection());
		expect(await creator.room.sealEpoch()).toMatchObject({ ok: true });
		// Observe the real handle after activation. A failed handoff must not strand it
		// outside the session's close, even though the durable head has already advanced.
		const activate = activation.activateCreatorSuccessorAdoption;
		let replacement: V3PlaneHandle | undefined;
		vi.spyOn(activation, "activateCreatorSuccessorAdoption").mockImplementation(async (input) => {
			const result = await activate(input);
			if (result.ok === true) replacement = result.handle as V3PlaneHandle;
			return result;
		});
		if (boundary === "retained reads") {
			const pause = successor.pauseCreatorSuccessorRetainedReads;
			vi.spyOn(successor, "pauseCreatorSuccessorRetainedReads").mockImplementation((plane) =>
				plane === replacement ? Promise.reject(failure) : pause(plane)
			);
		} else failRebind = true;
		await expect(creator.room.adoptCreatorSuccessor()).rejects.toBe(failure);
		failRebind = false;
		expect(creator.room.status()).toMatchObject({ continuity: "stalled", closeAuthority: "unavailable" });
		await expect(creator.room.adoptCreatorSuccessor()).rejects.toBe(failure);
		vi.restoreAllMocks();
		await creator.room.close();
		await creator.floor.close();
		expect(required(replacement).currentEphemeralAuthority()).toBeUndefined();

		const reopened = await fixture.open(0, { reopen: true });
		expect(reopened.room.authority()?.epoch).toBe(1);
		expect(migration.canonicalStateBytes(reopened.room.projection())).toEqual(before);
		await reopened.room.issue({ action: "placeBlock", id: "after", kind: "gold", x: 2, y: 1 });
		expect(await reopened.room.sealEpoch()).toMatchObject({ ok: true });
		await reopened.room.adoptCreatorSuccessor();
		expect(reopened.room.authority()?.epoch).toBe(2);
		expect(reopened.room.projection().blocks).toHaveLength(2);
	},
	60_000
);

it("rebuilds a recipient after a failed handoff and accepts the same verified offer on retry", async () => {
	const fixture = await readinessHoldRoom();
	const creator = await fixture.open(0);
	const writer = await fixture.open(1);
	linkSuccessorProtocol(creator, writer, { joinHandlersOnClose: true });
	await creator.room.issue({ action: "placeBlock", id: "before", kind: "stone", x: 1, y: 1 });
	expect(await creator.room.sealEpoch()).toMatchObject({ ok: true });
	await creator.room.adoptCreatorSuccessor();
	const request = { offer: await creator.room.exportCreatorSuccessor(), peers: [creator.networkNode.peerId] };
	const failure = new Error("recipient retained reads unavailable");
	vi.spyOn(successor, "pauseCreatorSuccessorRetainedReads").mockRejectedValueOnce(failure);
	await expect(writer.room.installCreatorSuccessor(request)).rejects.toBe(failure);
	await writer.room.installCreatorSuccessor(request);
	expect(writer.room.authority()).toEqual(creator.room.authority());
	expect(writer.room.projection()).toEqual(creator.room.projection());
	expect(writer.room.status().continuity).toBe("continuous");
	await writer.room.issue({ action: "placeBlock", id: "after", kind: "gold", x: 2, y: 1 });
}, 60_000);
