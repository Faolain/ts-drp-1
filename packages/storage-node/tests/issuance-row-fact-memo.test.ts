// fix/minimum-encodes (row 242): the native issuance row census encodes only the rows that changed.
//
// Every census read (retirementRows: the recovery census, the quote currency read, the retirement snapshot and its
// readback, ...) parsed each stored row and encoded it once to measure it. A host move reads the census at least
// twice, so encodes per move grew with the retained history. The parsed row, so its fact, is a pure function of the
// row's stored column values: the store's connection now remembers, per row key, the column values each fact was
// taken from, and a later read reuses the fact only when every stored column value is equal (bytes compared, nothing
// encoded) and the fact is within that read's byte limit (formal/issuance-row-fact-memo.qnt). Shown here: a repeated
// read of an unchanged store encodes nothing, a read after one issue encodes only that issue's rows, and every read
// image equals one computed afresh from its rows, including after another connection changed a column in place.
import { encodeCanonical, hashDomain } from "@ts-drp/canonical";
import { observeCanonicalCalls } from "@ts-drp/canonical/instrumentation";
import type { DurableIssuanceStore, DurableIssueCommit } from "@ts-drp/issuance-store";
import {
	durableIssuancePruningMaintenanceForStore,
	type DurableIssuanceRecoveryCensus,
	ISSUANCE_RETIREMENT_LIMITS,
	issuanceRetirementImage,
} from "@ts-drp/issuance-store/maintenance";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, expect, it } from "vitest";

import { d109bIssue } from "../../../tests/fixtures/phase-6b/issuance-retention-contract.js";
import { createNodeDurableIssuanceStore } from "../src/issuance.js";

const directories: string[] = [];
const stores: DurableIssuanceStore[] = [];
const closers: (() => void)[] = [];
afterEach(async () => {
	observeCanonicalCalls(undefined);
	for (const close of closers.splice(0)) close();
	await Promise.all(stores.splice(0).map((store) => store.close()));
	await Promise.all(directories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })));
});

const scope = { objectId: "row-fact-memo-room", author: "writer" };

async function populatedStore(issues: number): Promise<{ store: DurableIssuanceStore; primaryFilename: string }> {
	const directory = await mkdtemp(join(tmpdir(), "issuance-row-fact-memo-"));
	directories.push(directory);
	const primaryFilename = join(directory, "primary.sqlite");
	const store = createNodeDurableIssuanceStore({ primaryFilename });
	stores.push(store);
	const commits: DurableIssueCommit[] = [];
	// Every other row stays unpublished, so a later in-place publish changes a column.
	for (let epoch = 0; epoch < issues; epoch++) commits.push(await d109bIssue(store, scope, epoch, epoch % 2 === 0));
	const contextBytes = encodeCanonical({ historicalSource: "row-fact-memo-fixture" });
	const context = {
		digest: hashDomain("ts-drp/settlement-source-context/v1", contextBytes),
		exactCanonicalContextBytes: contextBytes,
	};
	await store.transactWriteSettlementPlan({
		scope,
		expectedRevision: null,
		plan: {
			scope,
			revision: 0,
			fenceSequence: 3,
			sourceContexts: [context],
			entries: [0, 1].map((sequence) => ({
				sourceContextDigest: context.digest,
				sourceSequence: sequence,
				sourceDigest: commits[sequence].envelope.digest,
				disposition: "rebase" as const,
				replacementSequence: sequence + 2,
			})),
		},
	});
	return { store, primaryFilename };
}

function census(store: DurableIssuanceStore): Promise<DurableIssuanceRecoveryCensus> {
	const maintenance = required(durableIssuancePruningMaintenanceForStore(store));
	return required(maintenance.readBoundedRecoveryCensus).call(maintenance, {
		objectId: scope.objectId,
		limits: ISSUANCE_RETIREMENT_LIMITS,
	});
}

/** The census image computed afresh from its rows (every row encoded; no remembered fact). */
const freshImage = (
	rows: Awaited<ReturnType<typeof census>>["rows"]
): {
	imageDigest: string;
	logicalBytes: number;
	lineageCount: number;
	issuedCount: number;
	outboxCount: number;
	planCount: number;
} => ({
	...issuanceRetirementImage(rows, scope.objectId),
});
const sameAsFresh = (value: Awaited<ReturnType<typeof census>>): void =>
	expect({ ...value.image }).toEqual(freshImage(value.rows));

it("a repeated census read of an unchanged store encodes no row", async () => {
	const { store } = await populatedStore(24);
	const first = await census(store);
	const rows =
		first.rows.lineages.length + first.rows.issued.length + first.rows.outbox.length + first.rows.plans.length;
	expect(rows).toBeGreaterThanOrEqual(50);
	for (let read = 0; read < 3; read++) {
		let encodes = 0;
		observeCanonicalCalls((kind) => {
			if (kind === "encode" && (new Error().stack ?? "").includes("node-issuance-store")) encodes++;
		});
		const again = await census(store);
		observeCanonicalCalls(undefined);
		expect(encodes, `store encodes in census read ${read + 2} of an unchanged store (${rows} rows)`).toBe(0);
		expect(again).toEqual(first);
	}
	sameAsFresh(first);
}, 60_000);

it("a census read after one issue encodes only the rows that issue changed", async () => {
	const { store } = await populatedStore(24);
	await census(store);
	await d109bIssue(store, scope, 24);
	let encodes = 0;
	observeCanonicalCalls((kind) => {
		if (kind === "encode" && (new Error().stack ?? "").includes("node-issuance-store")) encodes++;
	});
	const after = await census(store);
	observeCanonicalCalls(undefined);
	// The lineage (its next sequence), the new issued row and its outbox row.
	expect(encodes, "store encodes in the census read after one issue").toBeLessThanOrEqual(3);
	sameAsFresh(after);
}, 60_000);

it("a column another connection changes in place is read and measured again", async () => {
	const { store, primaryFilename } = await populatedStore(8);
	const before = await census(store);
	const pending = required(before.rows.outbox.find((row) => row.publishState === "pending"));
	expect(pending).toBeDefined();
	const database = new DatabaseSync(`${primaryFilename}.drp-issuance-v1.sqlite`);
	closers.push(() => database.close());
	database.exec("PRAGMA busy_timeout=5000");
	database.function("issuance_retirement_connection", (_objectId) => 1);
	database.function("issuance_retirement_record", (_o, _a, _s, _p, _d) => 1);
	const changed = database
		.prepare(
			"UPDATE issuance_outbox SET publish_state='published' WHERE object_id=? AND author=? AND author_sequence=?"
		)
		.run(scope.objectId, pending.author, pending.authorSequence);
	expect(changed.changes).toBe(1);
	const after = await census(store);
	expect(after.rows.outbox.find((row) => row.authorSequence === pending.authorSequence)?.publishState).toBe(
		"published"
	);
	expect(after.image.imageDigest).not.toBe(before.image.imageDigest);
	sameAsFresh(after);
}, 60_000);

function required<T>(value: T | null | undefined): T {
	if (value === null || value === undefined) throw new Error("expected fixture value is missing");
	return value;
}
