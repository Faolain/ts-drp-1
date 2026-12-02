import "fake-indexeddb/auto";
import type { DurableLiveJournalStore } from "@ts-drp/live-journal";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import {
	acknowledge,
	completedDrain,
	control,
	CURRENT,
	image,
	membership,
	mutate,
	OLD,
} from "./fixtures/journal-drain-ack-owed/scenario.js";
import { closedJournalCurrentEpochPlanWidthForSizing } from "../packages/node/src/internal/creator-closed-rollback-data.js";
import { createBrowserDurableLiveJournalStore } from "../packages/storage-browser/src/live-journal.js";
import { createNodeDurableLiveJournalStore } from "../packages/storage-node/src/live-journal.js";

// track-o-room-retention-split (creator, kill right after the signing unit) at c5: after the reopen, a lull
// acknowledged a completed journal drain, so the control owed the drained closed scope (candidate B, cb78ab115), and
// the creator's next issue, a genuine mutation, shed that scope's closed membership witness while it appended its row.
// The postimage was smaller than the capture, and the single-epoch plan bound, which measured the append as the
// postimage's growth over the capture, refused it: "creator issuance maintenance prefix sizing is unavailable:
// MAINTENANCE_JOURNAL_POSTIMAGE_NOT_GROWN:18224:16641". The shed bytes are a closed scope's, not this epoch's: the
// bound must measure the append over the capture as the shed leaves it, so it neither refuses the issue nor depends on
// how large the owed witness was.

const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
	for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

let opened = 0;
const journals = [
	[
		"sqlite",
		(): Promise<DurableLiveJournalStore> => {
			const directory = mkdtempSync(join(tmpdir(), "journal-owed-plan-"));
			cleanups.push(() => rmSync(directory, { recursive: true, force: true }));
			const store = createNodeDurableLiveJournalStore({ primaryFilename: join(directory, "journal.sqlite") });
			cleanups.push(() => store.close());
			return Promise.resolve(store);
		},
	],
	[
		"indexeddb",
		async (): Promise<DurableLiveJournalStore> => {
			const store = await createBrowserDurableLiveJournalStore({
				primaryDatabaseName: `journal-owed-plan-${process.pid}-${++opened}`,
			});
			cleanups.push(() => store.close());
			return store;
		},
	],
] as const;

const sum = (lengths: readonly number[]): number => lengths.reduce((total, length) => total + length, 0);

/** One issue's journal byte totals before and after its append, and its plan bound. */
interface Issue {
	readonly before: number;
	readonly after: number;
	width(): number;
}

describe.each(journals)("%s journal", (_name, open) => {
	// One acknowledged drain owing OLD, then the creator's next local issue on CURRENT, with OLD's witness padded.
	async function issueAfterAcknowledgement(witnessPadding: number): Promise<Issue> {
		const store = await open();
		await completedDrain(store, witnessPadding);
		await acknowledge(store);
		const owing = await control(store);
		if (owing === null) throw new Error("the acknowledged drain left no control");
		expect(owing.owedScopes).toEqual([OLD.scope]);
		expect(await membership(store, OLD.scope)).not.toBeNull();
		const before = await image(store);
		expect(await mutate(store)).toMatchObject({ ok: true });
		const after = await image(store);
		expect(await membership(store, OLD.scope)).toBeNull();
		const width = (): number =>
			closedJournalCurrentEpochPlanWidthForSizing({
				canonicalRows: before.rows,
				currentScope: CURRENT.scope,
				afterLocalCanonicalRowBytes: after.rows.map((bytes) => bytes.byteLength),
				appendCount: 1,
				appendReceived: false,
				author: "creator",
				control: owing,
			});
		return {
			before: sum(before.rows.map((bytes) => bytes.byteLength)),
			after: sum(after.rows.map((bytes) => bytes.byteLength)),
			width,
		};
	}

	it("the issue that sheds an owed closed witness larger than its own row is bounded, as with a small witness", async () => {
		const small = await issueAfterAcknowledgement(0);
		const large = await issueAfterAcknowledgement(2048);
		// The real append shrank the journal: the owed witness it shed outweighed the row it added.
		expect(large.after).toBeLessThan(large.before);
		expect(small.after).toBeGreaterThan(small.before);
		expect(large.width).not.toThrow();
		expect(large.width()).toBe(small.width());
	});
});
