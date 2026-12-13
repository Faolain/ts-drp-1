// Vertical Slice J (Track 1d, rows 325-328): Migration-free S6 incremental issuance row summary.
//
// Proves:
//   1. Steady transactIssue (admitted), readOutboxPage, compareAndMarkOutboxPublished, and
//      readBoundedRecoveryCensus scan O(1) SQLite rows regardless of retained history depth
//      (do NOT grow linearly with retained rows), preserving exact sorted row order (including
//      multi-author and surrogate vs BMP UTF-8 order) and exact retirement-image bound/digest.
//   2. Any foreign SQLite connection write (data_version bump) or foreign DDL (schema_version bump)
//      cleanly invalidates the incremental summary and falls back to full native read with 100%
//      identical results (G11).
//   3. Any rolled-back own transaction (total_changes bump without commit) cleanly invalidates the
//      incremental summary and falls back to full native read with 100% identical results (G11).
//   4. Close & reopen (initialization: "reopen") drops all in-memory summaries and reads fresh from
//      SQLite with 100% identical results (G5).
//   5. Settlement plan writes and published-prefix pruning keep the incremental summary 100%
//      identical to a fresh full read.
import { encodeCanonical, hashDomain } from "@ts-drp/canonical";
import type { DurableIssuanceStore, DurableIssueCommit, DurableIssueScope } from "@ts-drp/issuance-store";
import {
	durableIssuancePruningMaintenanceForStore,
	type DurableIssuanceRecoveryCensus,
	ISSUANCE_RETIREMENT_LIMITS,
	issuanceRetirementImage,
} from "@ts-drp/issuance-store/maintenance";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync, StatementSync } from "node:sqlite";
import { afterEach, expect, it } from "vitest";

import { d109bPruningInput } from "../../../tests/fixtures/phase-6b/issuance-retention-contract.js";
import { createNodeDurableIssuanceStore } from "../src/issuance.js";

const DEBUG_QUOTE_STATE = process.env.TS_DRP_DEBUG_QUOTE_STATE === "1";

const directories: string[] = [];
const stores: DurableIssuanceStore[] = [];
const closers: (() => void)[] = [];

afterEach(async () => {
	for (const close of closers.splice(0)) close();
	await Promise.all(stores.splice(0).map((store) => store.close()));
	await Promise.all(directories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })));
});

const OBJECT_ID = "s6-incremental-summary-room";
const scopeA: DurableIssueScope = Object.freeze({ objectId: OBJECT_ID, author: "author-a" });
const scopeB: DurableIssueScope = Object.freeze({ objectId: OBJECT_ID, author: "author-b" });

function commitFor(scope: DurableIssueScope, sequence: number, epoch = 0): DurableIssueCommit {
	const canonicalPreimageBytes = encodeCanonical({
		author: scope.author,
		authorSequence: sequence,
		epoch,
		kind: "drp-vertex",
		objectId: scope.objectId,
		protocolMajor: 3,
	});
	const envelope = {
		canonicalPreimageBytes,
		digest: hashDomain("ts-drp/vertex/v3", canonicalPreimageBytes),
		signature: new Uint8Array(64).fill((sequence + 1) & 0xff),
	};
	return {
		authorSequence: sequence,
		envelope,
		issuedRecord: { authorSequence: sequence, envelope, scope },
		outboxEntry: { authorSequence: sequence, envelope, scope },
	};
}

async function admittedIssue(
	store: DurableIssuanceStore,
	scope: DurableIssueScope,
	epoch = 0,
	quote?: Readonly<{ imageDigest: string; controlBytes: Uint8Array | null }>
): Promise<DurableIssueCommit> {
	return store.transactIssue(scope, async (sequence, admit) => {
		const commit = commitFor(scope, sequence, epoch);
		if (admit === undefined) throw new Error("native sign admission unavailable");
		const context =
			quote === undefined
				? undefined
				: {
						expectedIssuanceImageDigest: quote.imageDigest,
						expectedIssuanceControlBytes: quote.controlBytes,
					};
		await admit(commit.envelope.canonicalPreimageBytes, () => Promise.resolve(commit.envelope.signature), context);
		return commit;
	});
}

async function openStore(): Promise<{ store: DurableIssuanceStore; primaryFilename: string }> {
	const directory = await mkdtemp(join(tmpdir(), "issuance-s6-summary-"));
	directories.push(directory);
	const primaryFilename = join(directory, "primary.sqlite");
	const store = createNodeDurableIssuanceStore({ primaryFilename });
	stores.push(store);
	return { store, primaryFilename };
}

function rawConnection(primaryFilename: string): DatabaseSync {
	const database = new DatabaseSync(`${primaryFilename}.drp-issuance-v1.sqlite`);
	database.exec("PRAGMA busy_timeout=5000");
	database.function("issuance_retirement_connection", (_objectId) => 1);
	database.function("issuance_retirement_record", (_o, _a, _s, _p, _d) => 1);
	closers.push(() => database.close());
	return database;
}

function readCensus(store: DurableIssuanceStore): Promise<DurableIssuanceRecoveryCensus> {
	const reader = durableIssuancePruningMaintenanceForStore(store)?.readBoundedRecoveryCensus;
	if (reader === undefined) throw new Error("readBoundedRecoveryCensus unavailable");
	return reader({
		objectId: OBJECT_ID,
		limits: ISSUANCE_RETIREMENT_LIMITS,
	});
}

async function freshReopenCensus(primaryFilename: string): Promise<{
	census: DurableIssuanceRecoveryCensus;
	page: Awaited<ReturnType<DurableIssuanceStore["readOutboxPage"]>>;
}> {
	const verifier = createNodeDurableIssuanceStore({ primaryFilename, initialization: "reopen" });
	try {
		const census = await readCensus(verifier);
		const page = await verifier.readOutboxPage({ limit: 128 });
		return { census, page };
	} finally {
		await verifier.close();
	}
}

// Counts SQLite rows returned by `get()`, `all()`, and `iterate()` across all StatementSync calls in `run`.
async function countSqliteRows<T>(run: () => Promise<T>): Promise<{ result: T; rows: number; scanRows: number }> {
	const prototype = StatementSync.prototype as unknown as Record<string, (...args: unknown[]) => unknown>;
	const methods = ["get", "all", "iterate"] as const;
	const originals = new Map<string, (...args: unknown[]) => unknown>();
	for (const method of methods) {
		const fn = prototype[method];
		if (fn !== undefined) originals.set(method, fn);
	}
	let rows = 0;
	let scanRows = 0;
	const isTableScan = (sql: string): boolean =>
		/\bFROM\s+(?:lineages|issued_records|issuance_outbox|settlement_plans)\b/iu.test(sql) &&
		(/\bORDER\s+BY\b/iu.test(sql) || /\bLEFT\s+JOIN\b/iu.test(sql));
	for (const method of methods) {
		const original = originals.get(method);
		if (original === undefined) continue;
		prototype[method] = function (this: StatementSync, ...args: unknown[]): unknown {
			const scan = isTableScan(this.sourceSQL);
			const result = original.apply(this, args);
			if (method === "get" && result !== undefined) {
				rows += 1;
				if (scan) scanRows += 1;
			} else if (method === "all") {
				const n = (result as unknown[]).length;
				rows += n;
				if (scan) scanRows += n;
			} else if (method === "iterate") {
				const iterator = result as IterableIterator<unknown>;
				const next = iterator.next.bind(iterator);
				iterator.next = (...values: [] | [unknown]): IteratorResult<unknown> => {
					const item = next(...values);
					if (item.done !== true) {
						rows += 1;
						if (scan) scanRows += 1;
					}
					return item;
				};
			}
			return result;
		};
	}
	try {
		const result = await run();
		return { result, rows, scanRows };
	} finally {
		for (const [method, original] of originals) prototype[method] = original;
	}
}

it("steady issue, publish, outbox page, and recovery census scan O(1) SQLite rows regardless of retained depth", async () => {
	const { store, primaryFilename } = await openStore();
	const runSteadyMove = async (): Promise<DurableIssueCommit> => {
		const before = await readCensus(store);
		const commit = await admittedIssue(store, scopeA, 0, {
			imageDigest: before.image.imageDigest,
			controlBytes: before.control === null ? null : encodeCanonical(before.control),
		});
		await store.readOutboxPage({ limit: 128 });
		await store.compareAndMarkOutboxPublished({
			scope: scopeA,
			authorSequence: commit.authorSequence,
			digest: commit.envelope.digest,
		});
		await store.readOutboxPage({ limit: 128 });
		await readCensus(store);
		return commit;
	};

	// Warm up at 4 retained rows.
	for (let i = 0; i < 4; i++) await runSteadyMove();
	const early = await countSqliteRows(runSteadyMove);

	// Grow history to 36 retained rows.
	for (let i = 0; i < 32; i++) await runSteadyMove();
	const deep = await countSqliteRows(runSteadyMove);

	// Verify exact agreement with a fresh reopened store.
	const liveCensus = await readCensus(store);
	const livePage = await store.readOutboxPage({ limit: 128 });
	const fresh = await freshReopenCensus(primaryFilename);
	expect(liveCensus).toEqual(fresh.census);
	expect({ ...liveCensus.image }).toEqual({ ...issuanceRetirementImage(liveCensus.rows, OBJECT_ID) });
	expect(livePage).toEqual(fresh.page);
	expect(liveCensus.rows.issued).toHaveLength(38);

	if (!DEBUG_QUOTE_STATE) {
		// Base scans O(retained rows): ~300+ table-scan rows at depth 36 vs ~40 at depth 4.
		// With the migration-free incremental summary, table-scan rows on the steady move are O(1) (0!).
		expect(deep.scanRows, `deep table-scan rows (early=${early.scanRows}, deep=${deep.scanRows})`).toBeLessThanOrEqual(
			4
		);
		expect(
			deep.rows - early.rows,
			`SQLite row growth from 4 to 36 retained rows (early=${early.rows}, deep=${deep.rows})`
		).toBeLessThanOrEqual(4);
	}
}, 90_000);

it("preserves exact sorted multi-author row order (including SQLite BINARY vs UTF-16 order)", async () => {
	const { store, primaryFilename } = await openStore();
	// Author with U+1F600 (UTF-16 surrogate 0xD83D < 0xE000, but UTF-8 0xF0 > 0xEE!) vs U+E001 (UTF-8 0xEE).
	const scopeSurrogate: DurableIssueScope = { objectId: OBJECT_ID, author: "\u{1F600}" };
	const scopePrivateUse: DurableIssueScope = { objectId: OBJECT_ID, author: "\uE001" };
	// Insert out of sorted order across 4 authors.
	for (const s of [scopeB, scopeSurrogate, scopeA, scopePrivateUse]) {
		const c = await admittedIssue(store, s, 0);
		await store.compareAndMarkOutboxPublished({
			scope: s,
			authorSequence: c.authorSequence,
			digest: c.envelope.digest,
		});
	}
	await admittedIssue(store, scopeA, 0);

	const liveCensus = await readCensus(store);
	const livePage = await store.readOutboxPage({ limit: 128 });
	const fresh = await freshReopenCensus(primaryFilename);
	expect(liveCensus).toEqual(fresh.census);
	expect(livePage).toEqual(fresh.page);
	expect(liveCensus.rows.lineages.map((r) => r.author)).toEqual(fresh.census.rows.lineages.map((r) => r.author));
	expect(liveCensus.rows.issued.map((r) => [r.author, r.authorSequence])).toEqual(
		fresh.census.rows.issued.map((r) => [r.author, r.authorSequence])
	);
	expect(livePage.map((r) => [r.commit.issuedRecord.scope.author, r.commit.authorSequence])).toEqual(
		fresh.page.map((r) => [r.commit.issuedRecord.scope.author, r.commit.authorSequence])
	);
}, 60_000);

it("invalidates on foreign SQLite connection writes and DDL, falling back to identical full reads", async () => {
	const { store, primaryFilename } = await openStore();
	const c0 = await admittedIssue(store, scopeA, 0);
	const c1 = await admittedIssue(store, scopeA, 0);
	// Warm summaries on main + writer.
	const beforeCensus = await readCensus(store);
	const beforePage = await store.readOutboxPage({ limit: 128 });
	expect(beforePage[0]?.publishState).toBe("pending");

	// Foreign connection updates publish_state in place (data_version bump).
	const foreign = rawConnection(primaryFilename);
	foreign
		.prepare(
			"UPDATE issuance_outbox SET publish_state='published' WHERE object_id=? AND author=? AND author_sequence=?"
		)
		.run(OBJECT_ID, scopeA.author, c0.authorSequence);

	const afterForeignCensus = await readCensus(store);
	const afterForeignPage = await store.readOutboxPage({ limit: 128 });
	expect(afterForeignCensus.image.imageDigest).not.toBe(beforeCensus.image.imageDigest);
	expect(afterForeignCensus.rows.outbox[0]?.publishState).toBe("published");
	expect(afterForeignPage[0]?.publishState).toBe("published");
	expect(afterForeignCensus).toEqual((await freshReopenCensus(primaryFilename)).census);

	// Foreign DDL (schema_version bump).
	foreign.exec("CREATE TABLE s6_foreign_ddl_probe(x INTEGER)");
	foreign.exec("DROP TABLE s6_foreign_ddl_probe");

	// Subsequent issue on writer connection must detect the foreign writes and commit cleanly.
	const c2 = await admittedIssue(store, scopeA, 0);
	expect(c2.authorSequence).toBe(c1.authorSequence + 1);
	const afterIssue = await readCensus(store);
	expect(afterIssue).toEqual((await freshReopenCensus(primaryFilename)).census);
}, 60_000);

it("invalidates on rolled-back own transactions and close/reopen, matching fresh full reads", async () => {
	const { store, primaryFilename } = await openStore();
	const c0 = await admittedIssue(store, scopeA, 0);
	await store.compareAndMarkOutboxPublished({
		scope: scopeA,
		authorSequence: c0.authorSequence,
		digest: c0.envelope.digest,
	});
	await readCensus(store);
	await store.readOutboxPage({ limit: 128 });

	// 1. Rolled-back own publication (foreign digest -> ROLLBACK).
	await expect(
		store.compareAndMarkOutboxPublished({
			scope: scopeA,
			authorSequence: c0.authorSequence,
			digest: new Uint8Array(32).fill(0xaa),
		})
	).rejects.toThrow();

	// 2. Rolled-back own settlement plan write (wrong expectedRevision -> ROLLBACK).
	await expect(
		store.transactWriteSettlementPlan({
			scope: scopeA,
			expectedRevision: 99,
			plan: { scope: scopeA, revision: 100, fenceSequence: null, entries: [] },
		})
	).rejects.toThrow();

	// 3. Failed transactIssue that cancels its reserved intent in finally.
	await expect(
		store.transactIssue(scopeA, async (sequence, admit) => {
			const commit = commitFor(scopeA, sequence, 0);
			if (admit === undefined) throw new Error("admit unavailable");
			await admit(commit.envelope.canonicalPreimageBytes, () => Promise.reject(new Error("boom-sign")));
			return commit;
		})
	).rejects.toThrow();

	// After all rollbacks/failures, summary must match fresh reopened read 100%.
	const afterFailCensus = await readCensus(store);
	const afterFailPage = await store.readOutboxPage({ limit: 128 });
	const fresh1 = await freshReopenCensus(primaryFilename);
	expect(afterFailCensus).toEqual(fresh1.census);
	expect(afterFailPage).toEqual(fresh1.page);

	// 4. Close and reopen (G5): fresh connection starts empty and matches 100%.
	await store.close();
	const reopened = createNodeDurableIssuanceStore({ primaryFilename, initialization: "reopen" });
	stores.push(reopened);
	const reopenedCensus = await readCensus(reopened);
	const reopenedPage = await reopened.readOutboxPage({ limit: 128 });
	expect(reopenedCensus).toEqual(fresh1.census);
	expect(reopenedPage).toEqual(fresh1.page);
}, 60_000);

it("keeps incremental summary exact across settlement plan writes and published-prefix pruning", async () => {
	const { store, primaryFilename } = await openStore();
	const commits: DurableIssueCommit[] = [];
	for (let i = 0; i < 4; i++) {
		const c = await admittedIssue(store, scopeA, 0);
		commits.push(c);
		await store.compareAndMarkOutboxPublished({
			scope: scopeA,
			authorSequence: c.authorSequence,
			digest: c.envelope.digest,
		});
	}
	await readCensus(store);
	await store.readOutboxPage({ limit: 128 });

	// Write a settlement plan on main connection.
	const contextBytes = encodeCanonical({ historicalSource: "s6-plan-fixture" });
	const context = {
		digest: hashDomain("ts-drp/settlement-source-context/v1", contextBytes),
		exactCanonicalContextBytes: contextBytes,
	};
	const commit2 = commits[2];
	if (commit2 === undefined) throw new Error("missing commit 2");
	await store.transactWriteSettlementPlan({
		scope: scopeA,
		expectedRevision: null,
		plan: {
			scope: scopeA,
			revision: 0,
			fenceSequence: 3,
			sourceContexts: [context],
			entries: [
				{
					sourceContextDigest: context.digest,
					sourceSequence: 2,
					sourceDigest: commit2.envelope.digest,
					disposition: "rebase",
					replacementSequence: 3,
				},
			],
		},
	});
	expect(await readCensus(store)).toEqual((await freshReopenCensus(primaryFilename)).census);
	expect(await store.readOutboxPage({ limit: 128 })).toEqual((await freshReopenCensus(primaryFilename)).page);

	// Prune published prefix [0..1].
	const maintenance = durableIssuancePruningMaintenanceForStore(store);
	if (maintenance === undefined) throw new Error("maintenance unavailable");
	const state = await maintenance.inspectPruningState(scopeA);
	await maintenance.prunePublishedPrefix(d109bPruningInput(state, 0, 1));

	const afterPruneCensus = await readCensus(store);
	const afterPrunePage = await store.readOutboxPage({ limit: 128 });
	const fresh = await freshReopenCensus(primaryFilename);
	expect(afterPruneCensus).toEqual(fresh.census);
	expect(afterPrunePage).toEqual(fresh.page);
	expect(afterPruneCensus.rows.issued.map((r) => r.authorSequence)).toEqual([2, 3]);
}, 60_000);
