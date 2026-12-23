/* eslint-disable @typescript-eslint/explicit-function-return-type -- Native room helpers retain fixture types. */
// Part 5 of the rollover rebase-chain/skip suite (tests/fixtures/app-rollover-rebase-chain-skip/native.ts): drain cost counts, the undelivered bound, the profile.
import { expect, it } from "vitest";

import {
	admittedMovesLeaveTheBacklog,
	backlogCountsBatchedMoves,
	pendingDrainCost,
	profileHandBackSkipInstall,
	rebaseDrainCost,
	retainedResolutionCost,
} from "./fixtures/app-rollover-rebase-chain-skip/native.js";
import { V3_SETTLEMENT_DRAIN_TURN_ROWS } from "../packages/node/src/v3-live.js";
import { V3_ROOM_LOCAL_BACKLOG_LIMIT } from "../packages/node/src/v3-room.js";

it("a skip install resolving retained rows pays the native settlement turn once per drain, not once per row", async () => {
	const small = await retainedResolutionCost(8);
	const large = await retainedResolutionCost(32);
	// Every retained row is resolved: signed once, its move given back once.
	expect([small.givenBack, large.givenBack]).toEqual([8, 32]);
	expect([small.work.sourceExpirySignatures, large.work.sourceExpirySignatures]).toEqual([8, 32]);
	// The charged dependency turn and the retained contract preparation do not repeat per row.
	expect(large.work.dependencyTurns, "dependency turns, 32 rows vs 8").toBeLessThanOrEqual(
		small.work.dependencyTurns + 2
	);
	expect(large.work.retainedContractPreparations, "retained contract preparations, 32 rows vs 8").toBeLessThanOrEqual(
		small.work.retainedContractPreparations + 2
	);
	// Each further row adds at most its own signature's currency checks (two census reads around the
	// signing), not another turn's.
	expect(
		large.work.recoveryCensusReads - small.work.recoveryCensusReads,
		"census reads per further row"
	).toBeLessThanOrEqual((32 - 8) * 2.5);
	// Those currency checks read a database the settlement turn's reservation holds unchanged: proven by
	// the connection's revision, they read and encode no row, so the census reads that read every row
	// do not grow with the number of rows (they grew by two per row, each costing time in proportion to
	// the author's whole settlement state: O(rows x state) per install).
	expect(large.work.fullCensusReads, "full census reads, 32 rows vs 8").toBeLessThanOrEqual(
		small.work.fullCensusReads + 2
	);
	// One dependency turn classifies its census once: the seal. The first check after the hold owns the
	// turn's issuance reservation is an actual complete native and page read with the replay verified,
	// byte-identical to the classified inputs, so it reuses that classification (decision row 90; it was
	// a second complete census before). Every later check of the turn (the turn's own two, and the two
	// around its signing) reuses the held read: the reservation excludes every issuance writer for the
	// whole turn, and each reuse still checks the native current probe, the replay and the bound context
	// (six complete reads per turn originally).
	expect(
		[small.work.dependencyTurnCensusReads, large.work.dependencyTurnCensusReads],
		"complete census reads per dependency turn"
	).toEqual([small.work.dependencyTurns, large.work.dependencyTurns]);
	// The same holds for the issuance reads the turn's dependency checks repeat (outbox pages, plans,
	// lineages, issued closures already read): under the reservation they read no row again, so each
	// further row adds only its own reads (about 12 full reads per row; 23 when every re-read read
	// every row).
	expect(
		large.work.fullIssuanceReads - small.work.fullIssuanceReads,
		"full issuance reads per further row"
	).toBeLessThanOrEqual((32 - 8) * 16);
	// The whole 32-row install's work is bounded, whatever each further row adds: the reads above are
	// counted, so the ceilings hold at any host speed (63 full census reads and 1,110 full issuance reads
	// when written).
	expect(large.work.fullCensusReads, "full census reads, 32-row skip install").toBeLessThanOrEqual(75);
	expect(large.work.fullIssuanceReads, "full issuance reads, 32-row skip install").toBeLessThanOrEqual(1_300);
	// Work no counter sees: the install's fixed work dominates, so four times the rows cost at most twice as
	// much (about the same when written). In process CPU, which waiting for a busy host does not add to: the
	// wall clock here passed its limit on a loaded runner with every count unchanged.
	expect(large.cpuMs, "install CPU ms, 32 rows vs 8").toBeLessThanOrEqual(small.cpuMs * 2);
}, 1_500_000);

it(
	"the undelivered-move bound counts each move of a batched row, as hand-back records do",
	() => backlogCountsBatchedMoves(24),
	1_800_000
);

it(
	"an online Writer's admitted moves do not count against the undelivered bound (rollover off)",
	() => admittedMovesLeaveTheBacklog(V3_ROOM_LOCAL_BACKLOG_LIMIT + 36, 8),
	1_800_000
);

it("a drain replacing displaced rows pays its dependency turns once per drain, not once per row", async () => {
	const small = await rebaseDrainCost(4);
	const large = await rebaseDrainCost(16);
	expect([small.plan.rebase, large.plan.rebase], "replaced rows").toEqual([4, 16]);
	// The drain's dependency turns do not repeat per row: one preparation turn per chunk of
	// V3_SETTLEMENT_DRAIN_TURN_ROWS rows and one issue turn.
	const chunks = (rows: number) => Math.ceil(rows / V3_SETTLEMENT_DRAIN_TURN_ROWS);
	expect(large.work.dependencyTurns, "dependency turns, 16 rows vs 4").toBeLessThanOrEqual(
		small.work.dependencyTurns + (chunks(16) - chunks(4)) + 2
	);
	// The drain's complete census reads are bounded per chunk: they do not grow with the rows a chunk
	// replaces (six per row before: each row's own turn sealed, borrowed and checked the whole census).
	expect(
		[small.work.recoveryCensusReads, large.work.recoveryCensusReads],
		"complete census reads per drain chunk, 4 rows vs 16"
	).toSatisfy(([few, many]: number[]) => many / chunks(16) <= few / chunks(4) + 2);
}, 1_500_000);

it("a drain's preparation turn classifies its census once: N and 2N rows per chunk", async () => {
	const small = await rebaseDrainCost(4);
	const large = await rebaseDrainCost(8);
	expect([small.plan.rebase, large.plan.rebase], "replaced rows").toEqual([4, 8]);
	expect([small.work.preparationTurns, large.work.preparationTurns], "one preparation turn per chunk").toEqual([1, 1]);
	// Complete census reads per preparation turn: the seal only (six before), for N and 2N rows.
	expect(
		[small.work.preparationTurnCensusReads, large.work.preparationTurnCensusReads],
		"complete census reads per preparation turn, 4 rows vs 8"
	).toEqual([small.work.preparationTurns, large.work.preparationTurns]);
	// Each complete census authenticates every active source again: per further row, one
	// authentication per preparation turn (six before).
	const authentications = (work: typeof small.work, rows: number) => work.preparationTurnCensusReads * rows;
	expect(
		authentications(large.work, 8) - authentications(small.work, 4),
		"active-source authentications per further row"
	).toBeLessThanOrEqual(4);
}, 1_500_000);

it("a drain chunk checks its custody once for its sign contexts: N and 2N rows per chunk", async () => {
	const small = await rebaseDrainCost(4);
	const large = await rebaseDrainCost(8);
	expect([small.plan.rebase, large.plan.rebase], "replaced rows").toEqual([4, 8]);
	expect([small.work.preparationTurns, large.work.preparationTurns], "one chunk").toEqual([1, 1]);
	const perRow = (large.work.replacementCustodyChecks - small.work.replacementCustodyChecks) / 4;
	process.stdout.write(
		`CHUNK_CUSTODY_CHECKS ${JSON.stringify({ small: small.work.replacementCustodyChecks, large: large.work.replacementCustodyChecks, perRow })}\n`
	);
	expect(perRow, "replacement custody checks per further row, 4 rows vs 8 (five before)").toBeLessThanOrEqual(3);
}, 1_500_000);

it("a drain publishes its accepted rows from one outbox page per walk: N and 2N rows", async () => {
	const small = await rebaseDrainCost(4);
	const large = await rebaseDrainCost(8);
	expect([small.plan.rebase, large.plan.rebase], "replaced rows").toEqual([4, 8]);
	const perRow = (large.work.publicationOutboxReads - small.work.publicationOutboxReads) / 4;
	process.stdout.write(
		`PUBLICATION_OUTBOX_READS ${JSON.stringify({ small: small.work.publicationOutboxReads, large: large.work.publicationOutboxReads, perRow, rows: [small.work.publicationOutboxRows, large.work.publicationOutboxRows] })}\n`
	);
	expect(
		perRow,
		"publication outbox page reads per further replaced row, 4 rows vs 8 (one or more before)"
	).toBeLessThanOrEqual(0.5);
	expect(
		[small.work.publicationTasksOverOneRow, large.work.publicationTasksOverOneRow],
		"pending-publication tasks that published more than one row (each holds the plane's serial gate)"
	).toEqual([0, 0]);
}, 1_500_000);

it("a drain's preparation turn holding pending ingress classifies its census once", async () => {
	const measured = await pendingDrainCost(2 * V3_SETTLEMENT_DRAIN_TURN_ROWS);
	expect(measured.plan.rebase, "replaced rows").toBe(2 * V3_SETTLEMENT_DRAIN_TURN_ROWS);
	expect(measured.work.pendingPreparationTurns, "preparation turns sealed with pending ingress").toBeGreaterThanOrEqual(
		1
	);
	// Complete census reads per such turn: the seal only (the seal and every check before).
	expect(
		measured.work.pendingPreparationTurnCensusReads,
		"complete census reads by turns holding pending ingress"
	).toBe(measured.work.pendingPreparationTurns);
	expect(measured.work.preparationTurnCensusReads, "complete census reads per preparation turn").toBe(
		measured.work.preparationTurns
	);
}, 1_500_000);

it("a drain's reused preparation checks equal the complete census byte for byte (debug cross-check)", async () => {
	const prior = process.env.TS_DRP_DEBUG_CENSUS_REUSE;
	process.env.TS_DRP_DEBUG_CENSUS_REUSE = "1";
	try {
		const checked = await rebaseDrainCost(8);
		expect(checked.plan.rebase, "replaced rows under the cross-check").toBe(8);
	} finally {
		if (prior === undefined) delete process.env.TS_DRP_DEBUG_CENSUS_REUSE;
		else process.env.TS_DRP_DEBUG_CENSUS_REUSE = prior;
	}
}, 1_500_000);

it.runIf(process.env.SKIP_PROFILE === "1")(
	"profile: a skip install carrying about 60 hand-back records (deterministic counts and stage times)",
	() => profileHandBackSkipInstall(Number(process.env.SKIP_PROFILE_MOVES ?? 60)),
	1_800_000
);
