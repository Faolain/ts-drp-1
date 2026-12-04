// Delta program Q5 (formal/held-exclusion-currency.qnt, store reads; coordinator 2026-12-04: per-hold proofs for the
// store memos, issuance readLineage memo last). While the issuance store's native read reservation is held no
// connection can commit to the issuance file (G12), so the revision its connection reads once inside the hold is its
// revision for the rest of the hold. Before Q5 each memoized read inside the hold read it again (readLineage's memo
// begin and end, the census memo's begin and end, the census probe's capture and its checks): 18 revision statements
// per room move. The bar: one per hold. A new hold proves again and sees a write between holds; reads outside a hold
// are unchanged; TS_DRP_DEBUG_QUOTE_STATE=1 reads the revision every time.
import type { DurableIssuanceStore } from "@ts-drp/issuance-store";
import {
	durableIssuancePruningMaintenanceForStore,
	ISSUANCE_RETIREMENT_LIMITS,
} from "@ts-drp/issuance-store/maintenance";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { StatementSync } from "node:sqlite";
import { afterEach, expect, it } from "vitest";

import { d109bIssue } from "../../../tests/fixtures/phase-6b/issuance-retention-contract.js";
import { createNodeDurableIssuanceStore } from "../src/issuance.js";

const directories: string[] = [];
const stores: DurableIssuanceStore[] = [];
afterEach(async () => {
	await Promise.all(stores.splice(0).map((store) => store.close()));
	await Promise.all(directories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })));
});

const scope = { objectId: "held-revision-room", author: "writer" };

async function populatedStore(epochs = 3): Promise<DurableIssuanceStore> {
	const directory = await mkdtemp(join(tmpdir(), "issuance-held-revision-"));
	directories.push(directory);
	const store = createNodeDurableIssuanceStore({ primaryFilename: join(directory, "primary.sqlite") });
	stores.push(store);
	for (let epoch = 0; epoch < epochs; epoch++) await d109bIssue(store, scope, epoch);
	return store;
}

type Method = "all" | "get" | "iterate" | "run";
const METHODS: readonly Method[] = ["all", "get", "iterate", "run"];

/**
 * Counts executions of the connection revision statement (the one statement that reads pragma_data_version).
 * @returns The count so far and the restore.
 */
function revisionCounter(): { count(): number; stop(): void } {
	const prototype = StatementSync.prototype as unknown as Record<Method, (...args: unknown[]) => unknown>;
	const originals = new Map<Method, (...args: unknown[]) => unknown>(METHODS.map((name) => [name, prototype[name]]));
	let executed = 0;
	for (const [name, original] of originals) {
		prototype[name] = function (this: StatementSync, ...args: unknown[]): unknown {
			if (this.sourceSQL.includes("pragma_data_version")) executed++;
			return Reflect.apply(original, this, args);
		};
	}
	return {
		count: (): number => executed,
		stop(): void {
			for (const [name, original] of originals) prototype[name] = original;
		},
	};
}

type CensusReader = NonNullable<
	NonNullable<ReturnType<typeof durableIssuancePruningMaintenanceForStore>>["readBoundedRecoveryCensus"]
>;

/**
 * The store's bounded recovery census reader.
 * @param store The issuance store.
 * @returns Its census reader.
 */
function reader(store: DurableIssuanceStore): CensusReader {
	const census = durableIssuancePruningMaintenanceForStore(store)?.readBoundedRecoveryCensus;
	if (census === undefined) throw new Error("issuance store has no bounded recovery census");
	return census;
}
const input = { objectId: scope.objectId, limits: ISSUANCE_RETIREMENT_LIMITS };

async function acquire(store: DurableIssuanceStore): Promise<{ release(): Promise<void> }> {
	return (
		store as unknown as {
			acquireNativeReadReservation(input: { objectId: string }): Promise<{ release(): Promise<void> }>;
		}
	).acquireNativeReadReservation({ objectId: scope.objectId });
}

/**
 * One quote's issuance reads inside the hold: lineage reads, census reads, a census probe and its checks.
 * @param store The issuance store.
 * @returns The lineage's next issue number.
 */
async function quoteReads(store: DurableIssuanceStore): Promise<number> {
	const census = reader(store);
	let next = -1;
	for (let read = 0; read < 3; read++) next = Number((await store.readLineage(scope)).next);
	const observation = await census(input);
	const probe = census.captureCurrentProbe?.call(census, input, observation);
	if (probe === undefined) throw new Error("no census probe");
	await census(input);
	expect(await probe.checkCurrent()).toBe(true);
	expect(await probe.checkCurrent()).toBe(true);
	return next;
}

async function withDebug<T>(run: () => Promise<T>): Promise<T> {
	const prior = process.env.TS_DRP_DEBUG_QUOTE_STATE;
	process.env.TS_DRP_DEBUG_QUOTE_STATE = "1";
	try {
		return await run();
	} finally {
		if (prior === undefined) delete process.env.TS_DRP_DEBUG_QUOTE_STATE;
		else process.env.TS_DRP_DEBUG_QUOTE_STATE = prior;
	}
}

const debugRun = process.env.TS_DRP_DEBUG_QUOTE_STATE === "1";
const countBased = debugRun ? it.skip : it;

countBased(
	"a quote's issuance reads inside one hold read the store revision once (count-based)",
	async () => {
		const store = await populatedStore();
		const perHold: number[] = [];
		for (let index = 0; index < 3; index++) {
			const hold = await acquire(store);
			const revisions = revisionCounter();
			try {
				await quoteReads(store);
				await quoteReads(store);
			} finally {
				revisions.stop();
				await hold.release();
			}
			perHold.push(revisions.count());
		}
		console.info("ISSUANCE_HELD_REVISION_STATEMENTS", JSON.stringify(perHold));
		expect(perHold).toEqual([1, 1, 1]);
	},
	60_000
);

it("each hold proves again: an issue between holds is read by the next hold", async () => {
	const store = await populatedStore(2);
	const first = await acquire(store);
	let before: number;
	try {
		before = await quoteReads(store);
	} finally {
		await first.release();
	}
	await d109bIssue(store, scope, 2);
	const second = await acquire(store);
	try {
		expect(await quoteReads(store)).toBeGreaterThan(before);
	} finally {
		await second.release();
	}
}, 60_000);

it("with TS_DRP_DEBUG_QUOTE_STATE=1 every read inside the hold reads the revision", async () => {
	const store = await populatedStore();
	const hold = await acquire(store);
	const revisions = revisionCounter();
	try {
		await withDebug(async () => {
			await quoteReads(store);
		});
	} finally {
		revisions.stop();
		await hold.release();
	}
	expect(revisions.count()).toBeGreaterThan(3);
}, 60_000);
