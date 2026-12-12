import { describe, expect, it } from "vitest";

import {
	partitionWriterIndices,
	R10_ABSOLUTE_HEAP_LIMIT_BYTES,
	R10_ACCEPTANCE_SLOPE_LIMIT_BYTES,
	R10_CI_SLOPE_LIMIT_BYTES,
	R10_DEFAULT_WRITER_SHARDS,
	R10_DISPLACED_PER_EPOCH,
	R10_MAINTENANCE_PROOF_LIMIT_BYTES,
	R10_OFFLINE_COHORT_SIZE,
	R10_ORDINARY_PROOF_LIMIT_BYTES,
	R10_WRITERS,
	runR10Sharded,
} from "../scripts/production-hardening/phase-6c-r-64writer-endurance.mjs";

function isProcessAlive(pid: number): boolean {
	try {
		process.kill(pid, 0);
		return true;
	} catch {
		return false;
	}
}

describe("Phase 6c-r / R10 8-process sharded 64-writer endurance runner", () => {
	it("partitions all 63 non-creator writers disjointly across 7 writer shards (9 writers/shard) and validates bounds", async () => {
		const shards = partitionWriterIndices(R10_WRITERS, R10_DEFAULT_WRITER_SHARDS);
		expect(shards).toHaveLength(R10_DEFAULT_WRITER_SHARDS);
		expect(shards.map((entry) => entry.length)).toEqual([9, 9, 9, 9, 9, 9, 9]);
		const flattened = shards.flat();
		expect(flattened).toHaveLength(R10_WRITERS - 1);
		expect(new Set(flattened).size).toBe(R10_WRITERS - 1);
		expect(flattened[0]).toBe(1);
		expect(flattened.at(-1)).toBe(R10_WRITERS - 1);

		expect(() => partitionWriterIndices(R10_WRITERS, 0)).toThrow("R10_WRITER_SHARDS_INVALID");
		expect(() => partitionWriterIndices(R10_WRITERS, R10_WRITERS)).toThrow("R10_WRITER_SHARDS_INVALID");
		await expect(runR10Sharded({ epochs: 4, storageLayout: "invalid-layout" })).rejects.toThrow(
			"R10_STORAGE_LAYOUT_INVALID"
		);
	});

	it(
		"runs 64 genuine Ed25519 writers across 8 OS processes (1 creator + 7 writer shards) over real loopback TCP sockets with 0 digest drift, isolated creator memory gate, and 0 orphan processes",
		async () => {
			const epochs = Number(process.env.R10_EPOCHS ?? 10);
			const restartEvery = Number(process.env.R10_RESTART_EVERY ?? 5);
			const summary = await runR10Sharded({
				epochs,
				restartEvery,
				verbose: process.env.R10_VERBOSE === "1",
				writerShards: R10_DEFAULT_WRITER_SHARDS,
			});

			expect(summary.mode).toBe("sharded");
			expect(summary.writers).toBe(R10_WRITERS);
			expect(summary.completedTransitions).toBe(epochs);
			expect(summary.totalMovesAdmitted).toBe(R10_WRITERS * (epochs + 1));
			expect(summary.totalOfflineCohortReturns).toBe(R10_OFFLINE_COHORT_SIZE * epochs);
			expect(summary.totalDisplacedRecovered).toBe(R10_DISPLACED_PER_EPOCH * epochs);
			expect(summary.creatorRestarts).toBeGreaterThanOrEqual(2);
			expect(summary.creatorLullsMaintained).toBeGreaterThan(0);
			expect(summary.digestMismatches).toBe(0);
			expect(summary.proofExhaustions).toBe(0);

			expect(summary.peakMaintenanceProofBytes).toBeGreaterThan(0);
			expect(summary.peakMaintenanceProofBytes).toBeLessThanOrEqual(R10_MAINTENANCE_PROOF_LIMIT_BYTES);
			expect(summary.peakOrdinaryProofBytes).toBeGreaterThan(0);
			expect(summary.peakOrdinaryProofBytes).toBeLessThanOrEqual(R10_ORDINARY_PROOF_LIMIT_BYTES);

			expect(summary.evaluation.maximumHeapUsed).toBeLessThan(R10_ABSOLUTE_HEAP_LIMIT_BYTES);
			expect(summary.evaluation.maximumOwnedBytes).toBeLessThan(R10_ABSOLUTE_HEAP_LIMIT_BYTES);
			const expectedSlopeLimit = epochs >= 64 ? R10_ACCEPTANCE_SLOPE_LIMIT_BYTES : R10_CI_SLOPE_LIMIT_BYTES;
			expect(summary.evaluation.ownedBytesSlope).toBeLessThanOrEqual(expectedSlopeLimit);

			expect(summary.sharded.processCount).toBe(1 + R10_DEFAULT_WRITER_SHARDS);
			expect(summary.sharded.shardWriterCounts).toEqual([9, 9, 9, 9, 9, 9, 9]);
			expect(summary.sharded.wireStats.wirePubFrames).toBeGreaterThanOrEqual((R10_WRITERS - 1) * (epochs + 1));
			expect(summary.sharded.wireStats.wirePubBytes).toBeGreaterThan(0);
			expect(summary.sharded.wireStats.snapStreamsOpened).toBeGreaterThanOrEqual((R10_WRITERS - 1) * epochs);
			expect(summary.sharded.wireStats.snapBytes).toBeGreaterThan(0);

			expect(summary.sharded.childProcessSummary.spawnedCount).toBe(1 + R10_DEFAULT_WRITER_SHARDS);
			expect(summary.sharded.childProcessSummary.cleanExitCount).toBe(1 + R10_DEFAULT_WRITER_SHARDS);
			expect(summary.sharded.childProcessSummary.orphanCount).toBe(0);
			for (const pid of summary.sharded.childProcessSummary.pids) {
				expect(typeof pid).toBe("number");
				expect(isProcessAlive(pid)).toBe(false);
			}
		},
		Math.max(480_000, Number(process.env.R10_EPOCHS ?? 10) * 45_000)
	);
});
