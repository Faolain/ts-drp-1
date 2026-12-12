// fix/minimum-encodes (row 241): canonical encodes per issuance retirement transition.
//
// acquireRetirementControl captures the rows, their image and the control in one read transaction. Its transition
// (prepareFence / abortPrepared / commitPrepared) used to encode every row again three times before writing: the
// expected target image from the snapshot, the source image from a full re-read inside BEGIN IMMEDIATE, and the
// target image from the re-read rows; then the readback encoded every row once more, plus both controls' encodings
// for each of four byte compares. Now:
// - the snapshot also records the connection revision (total_changes, data_version, schema_version: G11) inside its
//   read transaction; equal right after BEGIN IMMEDIATE on the same connection proves the rows are the snapshot's,
//   so neither the re-read nor its two image digests is needed (formal/issuance-retirement-transition-proof.qnt);
// - the expected target reuses the snapshot's own row facts for every row object it keeps (an unchanged target is
//   the snapshot's image itself);
// - controls are compared by their stored bytes (decoding refuses unless the stored record is the encoding);
// - the readback stays a full read: it checks that the writes realized the target, which no revision can prove.
// Counted here: encodes made from the store's own frames (node-issuance-store.ts) during each transition.
import { encodeCanonical, hashDomain } from "@ts-drp/canonical";
import { observeCanonicalCalls } from "@ts-drp/canonical/instrumentation";
import type { DurableIssuanceStore, DurableIssueCommit } from "@ts-drp/issuance-store";
import {
	closeIssuanceRetirementProtectedRecords,
	ISSUANCE_RETIREMENT_LIMITS,
	issuanceRetirementPreparationWithPlanRewrite,
	type IssuanceRetirementRows,
} from "@ts-drp/issuance-store/maintenance";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";

import { retirementMaintenanceForStore } from "./issuance-retirement-maintenance.js";
import { d109bIssue, d109bPruningInput } from "../../../tests/fixtures/phase-6b/issuance-retention-contract.js";
import { createNodeDurableIssuanceStore } from "../src/issuance.js";

const directories: string[] = [];
const stores: DurableIssuanceStore[] = [];
afterEach(async () => {
	observeCanonicalCalls(undefined);
	await Promise.all(stores.splice(0).map((store) => store.close()));
	await Promise.all(directories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })));
});

const scope = { objectId: "transition-encodes-room", author: "writer" };

/**
 * Rows 0..4 with completed rebase entries 0 -> 1, 1 -> 2, 2 -> 3 and fence 4 (as issuance-retirement-plan-rewrite),
 * then `extra` later issued rows the retirement keeps.
 * @param extra - Number of later rows to issue.
 * @returns The SQLite store ready for a retirement transition.
 */
async function seededStore(extra: number): Promise<DurableIssuanceStore> {
	const directory = await mkdtemp(join(tmpdir(), "issuance-transition-encodes-"));
	directories.push(directory);
	const store = createNodeDurableIssuanceStore({ primaryFilename: join(directory, "primary.sqlite") });
	stores.push(store);
	const commits: DurableIssueCommit[] = [];
	for (let epoch = 0; epoch < 5; epoch++) commits.push(await d109bIssue(store, scope, epoch));
	const contextBytes = encodeCanonical({ historicalSource: "mechanical-custody-fixture" });
	const context = {
		digest: hashDomain("ts-drp/settlement-source-context/v1", contextBytes),
		exactCanonicalContextBytes: contextBytes,
	};
	const plan = {
		scope,
		revision: 0,
		fenceSequence: 4,
		sourceContexts: [context],
		entries: [0, 1, 2].map((sequence) => ({
			sourceContextDigest: context.digest,
			sourceSequence: sequence,
			sourceDigest: commits[sequence].envelope.digest,
			disposition: "rebase" as const,
			replacementSequence: sequence + 1,
		})),
	};
	await store.transactWriteSettlementPlan({ scope, expectedRevision: null, plan });
	const maintenance = retirementMaintenanceForStore(store);
	await maintenance.pruneAuthenticatedSettledPrefix(
		d109bPruningInput(await maintenance.inspectPruningState(scope), 3, 0)
	);
	for (let epoch = 5; epoch < 5 + extra; epoch++) await d109bIssue(store, scope, epoch);
	return store;
}

const rowCount = (rows: IssuanceRetirementRows): number =>
	rows.lineages.length + rows.issued.length + rows.outbox.length + rows.plans.length;

/**
 * Encodes made from the store's own frames while `run` runs, with their call sites.
 * @param run - The transition to measure.
 * @returns Total canonical encodes and counts by call site.
 */
async function storeEncodes(run: () => Promise<unknown>): Promise<{ count: number; sites: Record<string, number> }> {
	let count = 0;
	const sites: Record<string, number> = {};
	observeCanonicalCalls((kind) => {
		if (kind !== "encode") return;
		const stack = new Error().stack ?? "";
		if (!stack.includes("node-issuance-store")) return;
		count++;
		const frames = stack
			.split("\n")
			.filter((line) => line.includes("node-issuance-store") || line.includes("issuance-store/src/retirement"))
			.slice(0, 3)
			.map((line) =>
				line
					.trim()
					.replace(/^at /, "")
					.replace(/\(.*\/(packages\/[^)]*)\)/, "$1")
			);
		const key = frames.join(" < ");
		sites[key] = (sites[key] ?? 0) + 1;
	});
	try {
		await run();
	} finally {
		observeCanonicalCalls(undefined);
	}
	return { count, sites };
}

type Measured = { rows: number; prepare: number; commit: number };

async function measure(extra: number, floorEpoch: number | undefined): Promise<Measured> {
	const store = await seededStore(extra);
	const maintenance = retirementMaintenanceForStore(store);
	const read = await maintenance.acquireRetirementControl({ objectId: scope.objectId });
	const source = await maintenance.readBoundedRecoveryCensus({
		objectId: scope.objectId,
		limits: ISSUANCE_RETIREMENT_LIMITS,
	});
	const floor = floorEpoch === undefined ? {} : { floorEpoch };
	const protectedRecords = closeIssuanceRetirementProtectedRecords({
		control: read.control,
		rows: source.rows,
		throughEpoch: 3,
		...floor,
		protectedRecords: [],
	});
	const p = issuanceRetirementPreparationWithPlanRewrite(
		read.control,
		{ throughEpoch: 3, ...floor, decisionDigest: "a".repeat(64), sourceProofDigest: "b".repeat(64), protectedRecords },
		source.rows
	);
	const prepare = await storeEncodes(() => read.prepareFence(p));
	await read.release();
	const prepared = await maintenance.acquireRetirementControl({ objectId: scope.objectId });
	const commit = await storeEncodes(() => prepared.commitPrepared());
	await prepared.release();
	const label = `extra=${extra} floor=${floorEpoch ?? "legacy"} rows=${rowCount(source.rows)}`;
	console.log(`[transition-encodes] ${label} prepare=${prepare.count} commit=${commit.count}`);
	for (const [name, value] of [
		["prepare", prepare],
		["commit", commit],
	] as const)
		for (const [site, n] of Object.entries(value.sites).sort((a, b) => b[1] - a[1]))
			console.log(`[transition-encodes]   ${label} ${name} ${n} ${site}`);
	return { rows: rowCount(source.rows), prepare: prepare.count, commit: commit.count };
}

it.each([undefined, 3])(
	"a transition encodes each row once (its readback) beyond the preparation's own checks, floor %s",
	async (floorEpoch) => {
		const small = await measure(0, floorEpoch);
		const large = await measure(16, floorEpoch);
		const added = large.rows - small.rows;
		expect(added).toBeGreaterThanOrEqual(32);
		// Each added row that the retirement keeps unchanged costs the transition one encode: the readback's census.
		// (Before: the expected image, the re-read census, the target image and the readback, four per row.)
		expect(large.prepare - small.prepare, "prepareFence encodes per added row").toBeLessThanOrEqual(added);
		expect(large.commit - small.commit, "commitPrepared encodes per added row").toBeLessThanOrEqual(added);
	},
	120_000
);
