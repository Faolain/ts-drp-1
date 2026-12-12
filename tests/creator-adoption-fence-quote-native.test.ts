import type * as Canonical from "@ts-drp/canonical";
import { afterEach, expect, it, vi } from "vitest";

const canonicalCounter = vi.hoisted(() => ({
	activeWindow: null as null | { phase: "fence-quote" | "readiness"; epoch: number; decodes: number; encodes: number },
	history: [] as { phase: "fence-quote" | "readiness"; epoch: number; decodes: number; encodes: number }[],
}));

vi.mock("@ts-drp/canonical", async (importOriginal) => {
	const actual = await importOriginal<typeof Canonical>();
	return {
		...actual,
		decodeCanonical: (...args: Parameters<typeof actual.decodeCanonical>): unknown => {
			if (canonicalCounter.activeWindow !== null) canonicalCounter.activeWindow.decodes += 1;
			return actual.decodeCanonical(...args);
		},
		encodeCanonical: (...args: Parameters<typeof actual.encodeCanonical>): Uint8Array<ArrayBufferLike> => {
			if (canonicalCounter.activeWindow !== null) canonicalCounter.activeWindow.encodes += 1;
			return actual.encodeCanonical(...args);
		},
	};
});

import { closeLongRooms, runLongRoom } from "./fixtures/canvas-chat-lull/node-long-room.js";

// Decision rows 313-316 (perf/adoption-fence-quote, Track 3a):
// Eliminate redundant work in the creator's adoption settlement-drain fence quote and immediate
// post-fence readiness while preserving exact equivalence with the cold path (G10, G11, G22,
// noAdmissionBeforeReady):
//   1. Within one acquireClosedData call, reuse the recovery-role certificate's verified HeldTarget
//      for epochs n-1 and n-2 after a live checkHeldTarget + full prepareCreatorClosedSnapshotEvidence
//      instead of re-reading those same two snapshots from SQLite a second time.
//   2. Decode closed journal rows once per image across scopes in prepareClosedJournalMembershipPrefix,
//      and carry verified certificate membership prefixes on the held ImportFrame from
//      captureCreatorOrdinaryIssuanceProofSourceForFence to readProspectiveCreatorMaintenancePrefixesForSizing
//      (re-checking checkAvailable, checkCurrent, and readImage equality before reuse).
//   3. Decode capture.journal.canonicalRows and capture.signingRows once inside one synchronous
//      composeProspectiveCreatorMaintenancePrefixesForSizing invocation (no cross-quote state).
//   4. Drop the dead duplicate canonical encode of unchanged application material in
//      prepareCreatorOrdinarySourceReadinessForSizing.
//
// Model: packages/node/formal/creator-adoption-fence-quote.qnt (Apalache verified, 5 mutants).

const EPOCHS = 6;
const MATURE_FROM = 4;
const PRIOR_DEBUG_QUOTE_STATE = process.env.TS_DRP_DEBUG_QUOTE_STATE;

afterEach(async () => {
	canonicalCounter.activeWindow = null;
	canonicalCounter.history.length = 0;
	Reflect.deleteProperty(globalThis, "__creatorFenceQuoteHold");
	if (PRIOR_DEBUG_QUOTE_STATE === undefined) delete process.env.TS_DRP_DEBUG_QUOTE_STATE;
	else process.env.TS_DRP_DEBUG_QUOTE_STATE = PRIOR_DEBUG_QUOTE_STATE;
	expect(await closeLongRooms()).toEqual([]);
}, 300_000);

it("adoption fence quote eliminates duplicate snapshot target reads and redundant canonical decodes", async () => {
	delete process.env.TS_DRP_DEBUG_QUOTE_STATE;
	const snapshotReadsByFenceEpoch = new Map<number, number[]>();
	const readinessReadyOrder = new Set<number>();
	const admissionsBeforeReady: { epoch: number; path: unknown }[] = [];
	const refreshOutcomes = new Map<number, string>();
	let activeAcquisitionEpoch: number | null = null;

	const run = await runLongRoom(
		{
			app: "chat",
			host: "node",
			recipient: "writer",
			bound: "shipped",
			epochs: EPOCHS,
			moves: 6,
			lullMoves: 0,
		},
		{
			onEvent: (role, event) => {
				if (role !== "creator") return;
				const epoch = typeof event.epoch === "number" ? event.epoch : -1;
				if (event.kind === "closed-maintenance-acquisition-start" && event.purpose === "adoption-fence") {
					activeAcquisitionEpoch = epoch;
					snapshotReadsByFenceEpoch.set(epoch, []);
					canonicalCounter.activeWindow = { phase: "fence-quote", epoch, decodes: 0, encodes: 0 };
				} else if (event.kind === "closed-snapshot-preparation-declined" && activeAcquisitionEpoch !== null) {
					snapshotReadsByFenceEpoch.get(activeAcquisitionEpoch)?.push(epoch);
				} else if (event.kind === "closed-maintenance-acquisition-end" && event.purpose === "adoption-fence") {
					activeAcquisitionEpoch = null;
				} else if (event.kind === "creator-issuance-quote" && event.planEffect === "fence") {
					if (canonicalCounter.activeWindow?.phase === "fence-quote") {
						canonicalCounter.history.push({ ...canonicalCounter.activeWindow });
						canonicalCounter.activeWindow = null;
					}
				} else if (event.kind === "author-fence-issued" && epoch >= 0 && !readinessReadyOrder.has(epoch)) {
					canonicalCounter.activeWindow = { phase: "readiness", epoch, decodes: 0, encodes: 0 };
				} else if (event.kind === "ordinary-readiness-source-refresh" && typeof event.outcome === "string") {
					refreshOutcomes.set(epoch, event.outcome);
				} else if (event.kind === "ordinary-boundary-readiness") {
					if (event.prepared === true) readinessReadyOrder.add(epoch);
					if (canonicalCounter.activeWindow?.phase === "readiness") {
						canonicalCounter.history.push({ ...canonicalCounter.activeWindow });
						canonicalCounter.activeWindow = null;
					}
				} else if (event.kind === "creator-issuance-quote" && event.planEffect === null && epoch >= 1) {
					if (!readinessReadyOrder.has(epoch)) admissionsBeforeReady.push({ epoch, path: event.path });
				}
			},
		}
	);

	expect(run.epochs).toHaveLength(EPOCHS);
	expect(admissionsBeforeReady, "noAdmissionBeforeReady violated").toEqual([]);

	const matureEpochs = [...snapshotReadsByFenceEpoch.keys()].filter((ep) => ep >= MATURE_FROM).sort((a, b) => a - b);
	expect(matureEpochs.length, "not vacuous: mature adoption fences ran").toBeGreaterThanOrEqual(3);

	const summary = matureEpochs.map((ep) => {
		const reads = snapshotReadsByFenceEpoch.get(ep) ?? [];
		const uniqueReads = new Set(reads).size;
		const fenceWork = canonicalCounter.history.find((h) => h.phase === "fence-quote" && h.epoch === ep);
		const readyWork = canonicalCounter.history.find((h) => h.phase === "readiness" && h.epoch === ep);
		return {
			epoch: ep,
			snapshotReads: reads,
			duplicateSnapshotReads: reads.length - uniqueReads,
			fenceDecodes: fenceWork?.decodes ?? -1,
			fenceEncodes: fenceWork?.encodes ?? -1,
			readinessDecodes: readyWork?.decodes ?? -1,
			readinessEncodes: readyWork?.encodes ?? -1,
			refresh: refreshOutcomes.get(ep),
		};
	});
	console.log("ADOPTION_FENCE_QUOTE_WORK", JSON.stringify(summary));

	for (const row of summary) {
		expect(row.refresh, JSON.stringify(row)).toBe("joined-refresh-delivery");
		// Cut 1: certificate's verified HeldTargets for n-1 and n-2 are reused inside the same acquireClosedData
		// after live checkHeldTarget — zero duplicate snapshot reads per epoch.
		expect(row.duplicateSnapshotReads, JSON.stringify(row)).toBe(0);
		// Cut 2+3: single-pass journal/signing row decoding + held-frame membership prefix carry cuts
		// canonical decodes inside the mature fence quote well below baseline (1800-1972 -> <=1100).
		expect(row.fenceDecodes, JSON.stringify(row)).toBeGreaterThan(0);
		expect(row.fenceDecodes, JSON.stringify(row)).toBeLessThanOrEqual(1100);
		// Cut 4: single-pass readiness correspondence + skipping known non-vertex blobs cuts
		// readiness decodes well below baseline (e4: 898 -> <=780, e5+: 733-741 -> <=660).
		expect(row.readinessDecodes, JSON.stringify(row)).toBeGreaterThan(0);
		expect(row.readinessDecodes, JSON.stringify(row)).toBeLessThanOrEqual(row.epoch === 4 ? 780 : 660);
	}
}, 600_000);

it("holding the fence quote preserves noAdmissionBeforeReady and cold cross-check equivalence", async () => {
	process.env.TS_DRP_DEBUG_QUOTE_STATE = "1";
	const seam = globalThis as { __creatorFenceQuoteHold?(epoch: number): Promise<void> };
	const heldEpochs: number[] = [];
	const readinessReadyOrder = new Set<number>();
	const admissionsBeforeReady: { epoch: number; path: unknown }[] = [];
	let holdActive = false;
	let admittedWhileHeld = 0;

	seam.__creatorFenceQuoteHold = async (epoch: number): Promise<void> => {
		if (epoch !== 4) return;
		delete seam.__creatorFenceQuoteHold;
		heldEpochs.push(epoch);
		holdActive = true;
		await new Promise((resolve) => setTimeout(resolve, 60));
		holdActive = false;
	};

	const run = await runLongRoom(
		{
			app: "chat",
			host: "node",
			recipient: "writer",
			bound: "shipped",
			epochs: 5,
			moves: 3,
			lullMoves: 0,
		},
		{
			onEvent: (role, event) => {
				if (role !== "creator") return;
				const epoch = typeof event.epoch === "number" ? event.epoch : -1;
				if (event.kind === "ordinary-boundary-readiness" && event.prepared === true) {
					readinessReadyOrder.add(epoch);
				} else if (event.kind === "creator-issuance-quote" && event.planEffect === null && epoch >= 1) {
					if (holdActive) admittedWhileHeld += 1;
					if (!readinessReadyOrder.has(epoch)) admissionsBeforeReady.push({ epoch, path: event.path });
				}
			},
		}
	);

	expect(run.epochs).toHaveLength(5);
	expect(heldEpochs).toEqual([4]);
	expect(admittedWhileHeld).toBe(0);
	expect(admissionsBeforeReady).toEqual([]);
}, 600_000);
