import { decodeCanonical } from "@ts-drp/canonical";
import { afterEach, beforeEach, expect, it } from "vitest";

import {
	closeFixtures,
	dumpDatabase,
	installEnvironment,
	lullFixture,
	transition,
} from "./fixtures/track-m/room-retention-fixture.js";

// Track 47 (ii) follow-up, RED first: the issue right after a step-B birth fence sizes.
//
// Since 09fc6929 step B creates an absent owner control inside the decision's one room
// transaction, so the creator's first maintained lull (e4 here) decides on the retention path.
// Its AHE target is the completed kind-3 control without participant domains. Before that fix
// the first fence was always the existing path's, whose coordinator writes participant domains.
//
// The creator's close maintenance turns the snapshot pool over after a completed fence of the
// previous epoch (currentCreatorMaintenanceRequiresSnapshotReceiptCapture). It recognized that
// fence only by its domains. So after a step-B birth fence the next close ran no turnover, and the
// issue before it could not size the first mature recovery certificate (it names one generation
// more; only the preclose turnover alternative frees it):
//   creator issuance maintenance prefix sizing is unavailable:
//   MAINTENANCE_POST_ADOPTION_BRANCH_UNAVAILABLE
//   (both post-adoption alternatives: generation[]: MAINTENANCE_AUTHENTICATED_SOURCE_HEADROOM)
//
// What must hold: the creator's first maintained lull creates its AHE control in step B (the
// birth fence: revision 2, sequence 1, completed, no domains), and every later transition and
// lull of the room succeeds, on the retention path.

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

interface AheControl {
	readonly revision: number;
	readonly sequence: number;
	readonly completed: Readonly<{ throughEpoch: number; domains?: unknown }> | null;
}

async function aheControl(database: string): Promise<AheControl | undefined> {
	const dump = await dumpDatabase(database);
	const row = (dump["ahe:storageMeta"] ?? []).find(([key]) => String(key).startsWith("ahe-retirement:"));
	const record = (row?.[1] as { record?: unknown } | undefined)?.record;
	return record instanceof Uint8Array ? (decodeCanonical(record) as AheControl) : undefined;
}

it("the issue after the creator's step-B birth fence sizes, and the room keeps deciding on the retention path", async () => {
	const fixture = await lullFixture({ retention: true, creatorLull: true, seed: "retention-birth-fence-turnover" });
	const creator = await fixture.open("creator", fixture.creator);
	const recipient = await fixture.open("observer", fixture.observer, { receiveOnly: true });
	const failures: string[] = [];
	let birthFence: AheControl | undefined;
	for (let epoch = 0; epoch < EPOCHS; epoch++) {
		try {
			await transition(fixture, creator, recipient, epoch);
		} catch (error) {
			failures.push(`transition ${epoch}: ${error instanceof Error ? error.message : String(error)}`);
			break;
		}
		const before = await aheControl(fixture.host.database("creator"));
		const lulls = [await creator.room.maintainRecoveryPool(), await recipient.room.maintainRecoveryPool()];
		for (const lull of lulls)
			expect(["maintained", "not-needed", ...(epoch < 3 ? ["deferred"] : [])]).toContain(
				(lull as { kind: string }).kind
			);
		if (epoch + 1 === FIRST_CREATOR_LULL) {
			expect(before, "no AHE control before the creator's first maintained lull").toBeUndefined();
			birthFence = await aheControl(fixture.host.database("creator"));
		}
	}
	process.stdout.write(
		`RETENTION_BIRTH_FENCE ${JSON.stringify({ birthFence: birthFence && { revision: birthFence.revision, sequence: birthFence.sequence, throughEpoch: birthFence.completed?.throughEpoch, domains: birthFence.completed?.domains !== undefined }, failures, declined: declined.map((event) => event.reason), passes: passes.map((event) => [event.epoch, event.outcome, event.acquisition]) })}\n`
	);
	// The first maintained creator lull created the AHE control inside step B (its birth fence).
	expect(birthFence?.revision).toBe(2);
	expect(birthFence?.sequence).toBe(1);
	expect(birthFence?.completed?.throughEpoch).toBe(FIRST_CREATOR_LULL - 1);
	expect(birthFence?.completed?.domains).toBeUndefined();
	// Every transition sized and issued, the one right after the birth fence included.
	expect(failures).toEqual([]);
	// Every boundary decided on the retention path.
	expect(declined.map((event) => event.reason)).toEqual([]);
	expect(passes.filter((event) => event.outcome !== "applied")).toEqual([]);
	await fixture.stop(recipient);
	await fixture.stop(creator);
}, 600_000);
