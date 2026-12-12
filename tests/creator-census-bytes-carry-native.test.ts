// Vertical Slice A (rows 293-296) end-to-end RED/GREEN test:
// Proves on a steady Grid creator+writer room that:
//   (a) steady creator moves do NOT redundantly encode DurableIssuanceRecoveryCensus 3x
//       (0 encodes in readBoundedRecoveryCensus and captureRecoveryCensusCurrentProbe;
//       <= 1 census encode per round across creator.admit + creator.issue);
//   (b) rawLineage does NOT redundantly decode+re-encode unchanged pending_unsigned;
//   (c) TS_DRP_DEBUG_QUOTE_STATE=1 cross-checks carried bytes with zero divergence.
import { observeCanonicalCalls } from "@ts-drp/canonical/instrumentation";
import { afterEach, expect, it } from "vitest";

import { closeLongRooms, type RoleEndpoint, runLongRoom } from "./fixtures/track-m-apps/app-long-room.js";

afterEach(async () => {
	observeCanonicalCalls(undefined);
	expect(await closeLongRooms()).toEqual([]);
});

const STOP = new Error("CENSUS_CARRY_STOP_BEFORE_SEAL");

async function measureSteadyMoves(debugMode: boolean): Promise<{
	censusReadEncodes: number;
	censusProbeEncodes: number;
	censusWarmSourceEncodes: number;
	censusCarriedEncodes: number;
	rawLineageEncodes: number;
	rawLineageDecodes: number;
	rounds: number;
}> {
	const previousDebug = process.env.TS_DRP_DEBUG_QUOTE_STATE;
	if (debugMode) process.env.TS_DRP_DEBUG_QUOTE_STATE = "1";
	else delete process.env.TS_DRP_DEBUG_QUOTE_STATE;

	const warmup = 4;
	const rounds = 4;
	let ordinal = -1;
	let step = "setup";
	let recording = false;

	let censusReadEncodes = 0;
	let censusProbeEncodes = 0;
	let censusWarmSourceEncodes = 0;
	let censusCarriedEncodes = 0;
	let rawLineageEncodes = 0;
	let rawLineageDecodes = 0;

	const prevLimit = Error.stackTraceLimit;
	Error.stackTraceLimit = 40;
	observeCanonicalCalls((kind) => {
		if (!recording || step === "harness") return;
		const stack = new Error().stack ?? "";
		if (kind === "encode") {
			if (
				stack.includes("readBoundedRecoveryCensus") &&
				!stack.includes("issuanceRetirementImage") &&
				!stack.includes("issuanceRetirementRowFact") &&
				!stack.includes("retirementRows") &&
				!stack.includes("readRetirementControl") &&
				!stack.includes("encodeIssuanceRetirementControl")
			) {
				censusReadEncodes++;
			}
			if (stack.includes("captureRecoveryCensusCurrentProbe")) censusProbeEncodes++;
			else if (stack.includes("readCarriedCensusBytes")) censusCarriedEncodes++;
			else if (
				stack.includes("closedWarmSourceBytes") &&
				stack.includes("acquireCreatorOrdinaryIssuanceMaintenanceProof")
			)
				censusWarmSourceEncodes++;
			if (stack.includes("rawLineage")) rawLineageEncodes++;
		} else {
			if (stack.includes("rawLineage")) rawLineageDecodes++;
		}
	});

	const wrap = (role: "creator" | "writer", endpoint: RoleEndpoint): RoleEndpoint => {
		const wrapped: Record<string, unknown> = { ...endpoint };
		const label = (name: string, method: keyof RoleEndpoint, enter?: (args: unknown[]) => void): void => {
			const original = endpoint[method] as (...args: unknown[]) => Promise<unknown>;
			wrapped[method] = async (...args: unknown[]): Promise<unknown> => {
				enter?.(args);
				const prev = step;
				step = name;
				try {
					return await original(...args);
				} finally {
					step = prev;
				}
			};
		};
		label(`${role}.issue`, "issue", (args) => {
			if (role !== "creator") return;
			ordinal = Number(args[1]);
			recording = ordinal >= warmup && ordinal < warmup + rounds;
		});
		label(role === "creator" ? "creator.admit" : "writer.receive", "receive");
		label("harness", "published");
		wrapped.seal = (): Promise<never> => {
			recording = false;
			return Promise.reject(STOP);
		};
		return wrapped as unknown as RoleEndpoint;
	};

	try {
		const stopped = await runLongRoom(
			{ app: "grid", host: "node", recipient: "writer", creatorLull: false, epochs: 1, moves: warmup + rounds },
			(creator, writer) => [wrap("creator", creator), wrap("writer", writer)]
		).then(
			() => new Error("SEAL_NOT_REACHED"),
			(error: unknown) => error
		);
		if (stopped !== STOP && (stopped as { cause?: unknown } | undefined)?.cause !== STOP) {
			throw new Error(`steady run failed at ordinal ${ordinal} step ${step}`, { cause: stopped });
		}
	} finally {
		observeCanonicalCalls(undefined);
		Error.stackTraceLimit = prevLimit;
		if (previousDebug === undefined) delete process.env.TS_DRP_DEBUG_QUOTE_STATE;
		else process.env.TS_DRP_DEBUG_QUOTE_STATE = previousDebug;
	}

	return {
		censusReadEncodes,
		censusProbeEncodes,
		censusWarmSourceEncodes,
		censusCarriedEncodes,
		rawLineageEncodes,
		rawLineageDecodes,
		rounds,
	};
}

it("steady creator+writer moves eliminate 3x census encodes and redundant rawLineage verify encodes/decodes", async () => {
	const counts = await measureSteadyMoves(false);
	const totalCensusEncodesPerRound =
		(counts.censusReadEncodes +
			counts.censusProbeEncodes +
			counts.censusWarmSourceEncodes +
			counts.censusCarriedEncodes) /
		counts.rounds;
	const rawLineageEncodesPerRound = counts.rawLineageEncodes / counts.rounds;
	const rawLineageDecodesPerRound = counts.rawLineageDecodes / counts.rounds;

	// Before fix: 6 census encodes/round (3 on creator.admit + 3 on creator.issue);
	//             20 rawLineage encodes + 20 decodes/round (10 creator.issue + 10 writer.issue).
	// After fix:  0 in readBoundedRecoveryCensus, 0 in captureRecoveryCensusCurrentProbe,
	//             <= 1 total census encode/round (creator.admit encodes once for the new revision;
	//             next creator.issue reuses it at the unchanged revision);
	//             <= 8 rawLineage encodes + <= 8 decodes/round (2 unique pending blobs x 2 peers x 2).
	expect(counts.censusReadEncodes, "readBoundedRecoveryCensus encodes").toBe(0);
	expect(counts.censusProbeEncodes, "captureRecoveryCensusCurrentProbe encodes").toBe(0);
	expect(totalCensusEncodesPerRound, "total census encodes per round (was 6)").toBeLessThanOrEqual(1);
	expect(rawLineageEncodesPerRound, "rawLineage encodes per round (was 20)").toBeLessThanOrEqual(8);
	expect(rawLineageDecodesPerRound, "rawLineage decodes per round (was 20)").toBeLessThanOrEqual(8);
}, 120_000);

it("TS_DRP_DEBUG_QUOTE_STATE=1 cross-checks carried census bytes with zero divergence", async () => {
	const counts = await measureSteadyMoves(true);
	expect(counts.rounds).toBe(4);
}, 120_000);
