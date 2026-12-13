/* eslint-disable @typescript-eslint/explicit-function-return-type -- Local helpers retain native fixture types. */
// fix/replay-queue-yield (rows 246-249). The creator's retained-replay reads are jobs on the plane's
// registration FIFO. A job starts when its predecessor settles, and node:sqlite answers in the caller's
// task, so before the fix every queued read ran in one host turn: a burst of streams (targets asking at
// once, or streams resumed together after a seal's closing phase) did all of their native reads back to
// back. Each read job now starts in a host turn of its own. The replies each target receives are the
// same, in the same order. Model: packages/node/formal/retained-replay-read-turns.qnt.
import type * as V3LiveModule from "@ts-drp/node/v3-live";
import { MessageType } from "@ts-drp/types";
import { afterEach, expect, it, vi } from "vitest";

import {
	creatorDeliveryRoom,
	envelopeDigest,
	envelopeVertex,
	eventually,
} from "./fixtures/track-aa/creator-delivery-room.js";
import { place } from "./fixtures/track-aa/scenario.js";
import { closeFixtures, required } from "./fixtures/track-m/room-retention-fixture.js";
import { readV3RuntimeOwnerCensus, republishV3RetainedTo } from "../packages/node/src/v3-live.js";

const planes = vi.hoisted(() => new Map<string, V3LiveModule.V3PlaneHandle>());
vi.mock("@ts-drp/node/v3-live", async (importOriginal) => {
	const real = await importOriginal<typeof V3LiveModule>();
	return {
		...real,
		activateV3LivePlane: (...args: Parameters<typeof real.activateV3LivePlane>) => {
			const result = real.activateV3LivePlane(...args);
			if (result.ok) planes.set(args[0].networkNode.peerId, result.handle);
			return result;
		},
	};
});

afterEach(async () => {
	planes.clear();
	expect(await closeFixtures()).toEqual([]);
});

const ROWS = 6;
const TARGETS = 4;

for (const profile of ["shipped", "settlement"] as const) {
	it(`retained replay reads released together each run in a host turn of their own (${profile})`, async () => {
		const fixture = await creatorDeliveryRoom({ profile });
		const creator = await fixture.open(0);
		const ids = await place(creator, "retained", ROWS);
		await fixture.network.idle();
		const plane = required(planes.get(creator.peerId));
		const census = () => required(readV3RuntimeOwnerCensus(plane));
		expect(await eventually(() => census().admittedEgressControlJobs === 0, 5_000)).toBe(true);
		const targets = Array.from({ length: TARGETS }, (_, index) => fixture.bare(`turn-reader-${index}`).peerId);
		// Each target's acknowledged send completes in the caller's own task, as a fast local transport
		// can: no transport task separates one read job from the next.
		const received = new Map<string, string[]>(targets.map((target) => [target, []]));
		// The placement each replied row carries, by digest.
		const placedIds = new Map<string, string>();
		const send = creator.networkNode.sendMessage.bind(creator.networkNode);
		Object.assign(creator.networkNode, {
			sendMessage: async (...args: Parameters<typeof send>) => {
				const replies = received.get(args[0]);
				if (replies === undefined || args[1].type !== MessageType.MESSAGE_TYPE_V3_ENVELOPE) return send(...args);
				const digest = required(envelopeDigest(args[1]));
				const operation = envelopeVertex(args[1])?.operation as Readonly<Record<string, unknown>> | undefined;
				if (operation?.action === "placeBlock" && typeof operation.id === "string") placedIds.set(digest, operation.id);
				replies.push(digest);
			},
		});
		// Read jobs settled per host turn: the census counter sampled at every check phase.
		let last = census().retainedReplayReadTurns,
			maxPerTurn = 0,
			sampling = true;
		const sample = () => {
			const now = census().retainedReplayReadTurns;
			maxPerTurn = Math.max(maxPerTurn, now - last);
			last = now;
		};
		const tick = () => {
			if (!sampling) return;
			sample();
			setImmediate(tick);
		};
		setImmediate(tick);
		const startedTurns = last;
		// Every target asks in the same task: their streams' reads queue together.
		const results = await Promise.all(targets.map((target) => republishV3RetainedTo(plane, target)));
		sampling = false;
		sample();
		expect(results.every((result) => result.ok)).toBe(true);
		const first = required(received.get(required(targets[0])));
		// The same replies, in the same order, for every target: the whole journal once, issue order kept.
		expect(new Set(first).size).toBe(first.length);
		expect(first.map((digest) => placedIds.get(digest)).filter((id) => id !== undefined)).toEqual(ids);
		for (const target of targets) expect(received.get(target)).toEqual(first);
		// Every row of every target was read (prepare, one read per row, the final turn), and no host turn
		// ran more than one of those reads.
		expect(census().retainedReplayReadTurns - startedTurns).toBeGreaterThanOrEqual(TARGETS * (first.length + 2));
		expect(maxPerTurn, "retained read jobs settled in one host turn").toBe(1);
	}, 60_000);
}
