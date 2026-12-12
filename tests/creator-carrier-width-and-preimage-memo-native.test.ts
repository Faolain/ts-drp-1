// Vertical Slice E (Track 1b, rows 309-312) end-to-end RED/GREEN test:
// Proves on a steady Grid creator+writer room that:
//   (a) steady creator moves (creator.admit + creator.issue) do NOT re-encode the 6
//       observation carriers via closedObservationCarrierBytes inside
//       acquireCreatorOrdinaryIssuanceMaintenanceProof (0 encodes on steady moves,
//       eliminating the O(retained rows) live-journal canonicalRows re-encode);
//   (b) steady creator moves do NOT decode unchanged rows.issued canonicalPreimageBytes
//       O(issued) times per move inside readOrdinarySettlementCapacity (decodes stay O(1));
//   (c) TS_DRP_DEBUG_QUOTE_STATE=1 cross-checks exact carrier widths, static carriers,
//       and preimage memo hits against fresh encode/decode with zero divergence.
import { observeCanonicalCalls } from "@ts-drp/canonical/instrumentation";
import { afterEach, expect, it } from "vitest";

import { closeLongRooms, type RoleEndpoint, runLongRoom } from "./fixtures/track-m-apps/app-long-room.js";

afterEach(async () => {
	observeCanonicalCalls(undefined);
	expect(await closeLongRooms()).toEqual([]);
});

const STOP = new Error("CARRIER_WIDTH_PREIMAGE_MEMO_STOP_BEFORE_SEAL");

async function measureSteadyMoves(debugMode: boolean): Promise<{
	observationCarrierEncodes: number;
	settlementIssuedRowDecodes: number;
	settlementTotalDecodes: number;
	rounds: number;
}> {
	const previousDebug = process.env.TS_DRP_DEBUG_QUOTE_STATE;
	if (debugMode) process.env.TS_DRP_DEBUG_QUOTE_STATE = "1";
	else delete process.env.TS_DRP_DEBUG_QUOTE_STATE;

	const warmup = 8;
	const rounds = 4;
	let ordinal = -1;
	let step = "setup";
	let recording = false;

	let observationCarrierEncodes = 0;
	let settlementIssuedRowDecodes = 0;
	let settlementTotalDecodes = 0;

	const prevLimit = Error.stackTraceLimit;
	Error.stackTraceLimit = 40;
	observeCanonicalCalls((kind) => {
		if (!recording || step === "harness") return;
		const stack = new Error().stack ?? "";
		if (kind === "encode") {
			if (
				stack.includes("closedObservationCarrierBytes") &&
				stack.includes("acquireCreatorOrdinaryIssuanceMaintenanceProof") &&
				!stack.includes("closedWarmSourceBytes")
			) {
				observationCarrierEncodes++;
			}
		} else {
			if (stack.includes("readOrdinarySettlementCapacity")) {
				settlementTotalDecodes++;
				if (
					stack.includes("readOrdinarySettlementIssuedPreimageFacts") ||
					(!stack.includes("ordinaryPreviewAppendCandidate") &&
						!stack.includes("settlementReplacementLastLogicalTimeFromPreimage") &&
						!stack.includes("readCreatorOrdinaryPreimageCapacityForSizing") &&
						!stack.includes("previewCreatorOrdinarySuccessorSettlement"))
				) {
					settlementIssuedRowDecodes++;
				}
			}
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
		observationCarrierEncodes,
		settlementIssuedRowDecodes,
		settlementTotalDecodes,
		rounds,
	};
}

it("steady creator moves eliminate 6x observation carrier encodes and O(issued) settlement preimage decodes", async () => {
	const counts = await measureSteadyMoves(false);
	const carrierEncodesPerRound = counts.observationCarrierEncodes / counts.rounds;
	const issuedRowDecodesPerRound = counts.settlementIssuedRowDecodes / counts.rounds;
	const totalSettlementDecodesPerRound = counts.settlementTotalDecodes / counts.rounds;

	// Before fix (perf/census-bytes-carry):
	//   - observationCarrierEncodes: 12 encodes/round (6 on creator.admit + 6 on creator.issue)
	//     re-encoding the full O(retained rows) live journal on every move;
	//   - settlementIssuedRowDecodes: ~2 * rows.issued.length + 1 per round (~21 at warmup=8,
	//     ~117 at deep warmup=48), growing O(issued) per move.
	// After fix:
	//   - observationCarrierEncodes: 0 on steady moves (exact width for journal carrier +
	//     per-seed exact bytes for unchanged static carriers 1..5);
	//   - settlementIssuedRowDecodes: <= 2 per round (1 candidatePreimage on creator.issue +
	//     1 newly added issued row on creator.admit; unchanged rows.issued hit the exact-bytes memo);
	//   - totalSettlementDecodes: flat O(1) <= 12 per round regardless of retained issued depth.
	expect(carrierEncodesPerRound, "observation carrier encodes per round (was 12)").toBe(0);
	expect(
		issuedRowDecodesPerRound,
		"readOrdinarySettlementCapacity issued-row decodes per round (was O(issued))"
	).toBeLessThanOrEqual(2);
	expect(
		totalSettlementDecodesPerRound,
		"readOrdinarySettlementCapacity total decodes per round (flat O(1))"
	).toBeLessThanOrEqual(12);
}, 120_000);

it("TS_DRP_DEBUG_QUOTE_STATE=1 cross-checks carrier widths and preimage memo hits with zero divergence", async () => {
	const counts = await measureSteadyMoves(true);
	expect(counts.rounds).toBe(4);
}, 120_000);
