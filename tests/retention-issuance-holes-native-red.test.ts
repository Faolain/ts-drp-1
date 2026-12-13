import { decodeCanonical } from "@ts-drp/canonical";
import { afterEach, beforeEach, expect, it } from "vitest";

import {
	closeFixtures,
	dumpDatabase,
	installEnvironment,
	lullFixture,
	transition,
} from "./fixtures/track-m/room-retention-fixture.js";

// Track 47 (ii) follow-up, RED first: a retention decision leaves the issuance control the
// existing path leaves for the same boundary.
//
// The issuance owner deletes nothing at a boundary; its decision is the completed control:
// the floor, and the protected records (holes) below it that the issuance pruner must keep.
// A record stays a hole while the journal still holds an accepted entry of its scope
// (closedIssuanceProtectedRecordsForRetirement, the `physicalScopes` rule).
//
// The existing path runs several passes per boundary: its first pass retires the journal
// prefixes, and its later pass of the same boundary recomputes the holes on the journal that
// pass left, so the records whose journal entries the boundary retired are no longer holes. The
// retention path decides the whole boundary in one decision, but computed the holes from the
// journal BEFORE that same decision retires its prefixes. So every stage-1 decision kept the
// previous floor epoch's records as holes for one more boundary (track-m long room: creator
// e4 [0..4], e5 [5,6], e6 [7,8]; the existing path [] at each), and the pruner could not drain
// them until the next boundary. Since 09fc6929 this starts at the creator's first maintained
// lull (e4); before, at e5. It is also the creator-side difference tm-settle reports.
//
// What must hold: after every maintained creator lull, the creator's completed issuance control
// (floor, through epoch, and holes by author sequence) is the same on the retention path as on
// the existing path, for the same room.

const EPOCHS = 7;
const FIRST_CREATOR_LULL = 4;

const passes: Readonly<Record<string, unknown>>[] = [];
const declined: Readonly<Record<string, unknown>>[] = [];
let restore: (() => void) | undefined;
beforeEach(() => {
	passes.length = 0;
	declined.length = 0;
	restore = installEnvironment((event) => {
		if (event.kind === "room-retention-pass") passes.push(event);
		if (event.kind === "room-retention-declined") declined.push(event);
	});
});
afterEach(async () => {
	restore?.();
	expect(await closeFixtures()).toEqual([]);
});

interface IssuanceFence {
	readonly epoch: number;
	readonly throughEpoch: number | null;
	readonly floorEpoch: number | null;
	readonly holes: readonly number[];
}

async function issuanceFence(database: string, epoch: number): Promise<IssuanceFence> {
	const dump = await dumpDatabase(database);
	const row = (dump["issuance:retirementControls"] ?? []).find(([key]) => String(key).startsWith("creator:"));
	const record = (row?.[1] as { record?: unknown } | undefined)?.record;
	const control = (record instanceof Uint8Array ? decodeCanonical(record) : undefined) as
		| {
				completed: Readonly<{
					throughEpoch: number;
					floorEpoch?: number;
					protectedRecords: readonly Readonly<{ authorSequence: number }>[];
				}> | null;
		  }
		| undefined;
	const completed = control?.completed ?? null;
	return {
		epoch,
		throughEpoch: completed?.throughEpoch ?? null,
		floorEpoch: completed?.floorEpoch ?? null,
		holes: (completed?.protectedRecords ?? []).map((hole) => hole.authorSequence).sort((a, b) => a - b),
	};
}

async function creatorFences(retention: boolean): Promise<IssuanceFence[]> {
	const fixture = await lullFixture({ retention, creatorLull: true, seed: `retention-issuance-holes-${retention}` });
	const creator = await fixture.open("creator", fixture.creator);
	const recipient = await fixture.open("observer", fixture.observer, { receiveOnly: true });
	const fences: IssuanceFence[] = [];
	for (let epoch = 0; epoch < EPOCHS; epoch++) {
		await transition(fixture, creator, recipient, epoch);
		const lulls = [await creator.room.maintainRecoveryPool(), await recipient.room.maintainRecoveryPool()];
		for (const lull of lulls)
			expect(["maintained", "not-needed", ...(epoch < 3 ? ["deferred"] : [])]).toContain(
				(lull as { kind: string }).kind
			);
		if (epoch + 1 >= FIRST_CREATOR_LULL) fences.push(await issuanceFence(fixture.host.database("creator"), epoch + 1));
	}
	await fixture.stop(recipient);
	await fixture.stop(creator);
	return fences;
}

it("after every maintained creator lull the retention path leaves the existing path's issuance control", async () => {
	const retention = await creatorFences(true);
	// The retention path decided every boundary (no decline, every pass applied).
	expect(declined.map((event) => event.reason)).toEqual([]);
	expect(passes.length).toBeGreaterThan(0);
	expect(passes.filter((event) => event.outcome !== "applied")).toEqual([]);
	const existing = await creatorFences(false);
	process.stdout.write(`RETENTION_ISSUANCE_HOLES ${JSON.stringify({ retention, existing })}\n`);
	expect(retention.length).toBe(EPOCHS - FIRST_CREATOR_LULL + 1);
	for (const fence of retention) expect(fence.throughEpoch, `epoch ${fence.epoch}`).toBe(fence.epoch - 1);
	expect(retention).toEqual(existing);
}, 900_000);
