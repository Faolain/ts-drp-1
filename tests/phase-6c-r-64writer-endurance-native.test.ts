import { describe, expect, it } from "vitest";

import {
	evaluateR10Report,
	R10_ABSOLUTE_HEAP_LIMIT_BYTES,
	R10_ACCEPTANCE_EPOCHS,
	R10_ACCEPTANCE_SLOPE_LIMIT_BYTES,
	R10_CI_SLOPE_LIMIT_BYTES,
	R10_DISPLACED_PER_EPOCH,
	R10_MAINTENANCE_PROOF_LIMIT_BYTES,
	R10_OFFLINE_COHORT_SIZE,
	R10_ORDINARY_PROOF_LIMIT_BYTES,
	R10_WRITERS,
	r10SemanticDigest,
	runR10Subprocess,
} from "../scripts/production-hardening/phase-6c-r-64writer-endurance.mjs";

interface SyntheticEpochRecord {
	admittedMoves: number;
	anchorDigest: string;
	epoch: number;
	recoveredDisplaced: number;
	worldBytes: number;
	worldDigest: string;
}

interface SyntheticHeapSample {
	epoch: number;
	gcTurns: number;
	memory: {
		arrayBuffers: number;
		external: number;
		heapUsed: number;
		ownedBytes: number;
		rss: number;
	};
	postGc: boolean;
}

function syntheticR10Report(targetEpochs = R10_ACCEPTANCE_EPOCHS): {
	completedTransitions: number;
	creatorLullsMaintained: number;
	creatorRestarts: number;
	digestMismatches: number;
	epochRecords: SyntheticEpochRecord[];
	peakMaintenanceProofBytes: number;
	peakOrdinaryProofBytes: number;
	proofExhaustions: number;
	samples: SyntheticHeapSample[];
	semanticDigest: string;
	targetEpochs: number;
	totalDisplacedRecovered: number;
	totalMovesAdmitted: number;
	totalOfflineCohortReturns: number;
	writers: number;
} {
	const epochRecords: SyntheticEpochRecord[] = Array.from({ length: targetEpochs + 1 }, (_, epoch) => ({
		admittedMoves: R10_WRITERS,
		anchorDigest: epoch.toString(16).padStart(64, "a"),
		epoch,
		recoveredDisplaced: epoch === 0 ? 0 : R10_DISPLACED_PER_EPOCH,
		worldBytes: 12_288,
		worldDigest: epoch.toString(16).padStart(64, "b"),
	}));
	const samples: SyntheticHeapSample[] = Array.from({ length: targetEpochs + 1 }, (_, epoch) => ({
		epoch,
		gcTurns: 3,
		memory: {
			arrayBuffers: 4_000_000,
			external: 6_000_000,
			heapUsed: 80_000_000,
			ownedBytes: 84_000_000,
			rss: 140_000_000,
		},
		postGc: true,
	}));
	return {
		completedTransitions: targetEpochs,
		creatorLullsMaintained: Math.max(1, targetEpochs - 2),
		creatorRestarts: Math.floor(targetEpochs / 10) + 1,
		digestMismatches: 0,
		epochRecords,
		peakMaintenanceProofBytes: 1_500_000,
		peakOrdinaryProofBytes: 700_000,
		proofExhaustions: 0,
		samples,
		semanticDigest: r10SemanticDigest(epochRecords),
		targetEpochs,
		totalDisplacedRecovered: R10_DISPLACED_PER_EPOCH * targetEpochs,
		totalMovesAdmitted: R10_WRITERS * (targetEpochs + 1),
		totalOfflineCohortReturns: R10_OFFLINE_COHORT_SIZE * targetEpochs,
		writers: R10_WRITERS,
	};
}

describe("Phase 6c-r / R10 64-active-writer continuous same-room endurance gate", () => {
	it("enforces fail-closed R10 acceptance invariants on evaluator mutants", () => {
		const valid = syntheticR10Report(R10_ACCEPTANCE_EPOCHS);
		const evaluated = evaluateR10Report(valid);
		expect(evaluated).toMatchObject({
			acceptanceEligible: true,
			arrayBufferSlope: 0,
			completedTransitions: R10_ACCEPTANCE_EPOCHS,
			digestMismatches: 0,
			heapSlope: 0,
			ownedBytesSlope: 0,
			slopeLimit: R10_ACCEPTANCE_SLOPE_LIMIT_BYTES,
		});

		const wrongWriters = syntheticR10Report();
		wrongWriters.writers = 32;
		expect(() => evaluateR10Report(wrongWriters)).toThrow("R10_WRITER_COUNT_INVALID");

		const digestDrift = syntheticR10Report();
		digestDrift.digestMismatches = 1;
		expect(() => evaluateR10Report(digestDrift)).toThrow("R10_SEMANTIC_DIGEST_MISMATCH");

		const proofOverCap = syntheticR10Report();
		proofOverCap.peakMaintenanceProofBytes = R10_MAINTENANCE_PROOF_LIMIT_BYTES + 1;
		expect(() => evaluateR10Report(proofOverCap)).toThrow("R10_MAINTENANCE_PROOF_CAP_BREACH");

		const ordinaryOverCap = syntheticR10Report();
		ordinaryOverCap.peakOrdinaryProofBytes = R10_ORDINARY_PROOF_LIMIT_BYTES + 1;
		expect(() => evaluateR10Report(ordinaryOverCap)).toThrow("R10_ORDINARY_PROOF_CAP_BREACH");

		const heapOverCeiling = syntheticR10Report();
		const targetSample = heapOverCeiling.samples[50];
		expect(targetSample).toBeDefined();
		if (targetSample !== undefined) {
			targetSample.memory.heapUsed = R10_ABSOLUTE_HEAP_LIMIT_BYTES;
			targetSample.memory.ownedBytes = R10_ABSOLUTE_HEAP_LIMIT_BYTES + targetSample.memory.arrayBuffers;
		}
		expect(() => evaluateR10Report(heapOverCeiling)).toThrow("R10_HEAP_ABSOLUTE_EXCEEDED");

		const leaking = syntheticR10Report();
		for (const sample of leaking.samples) {
			const growth = sample.epoch * (R10_ACCEPTANCE_SLOPE_LIMIT_BYTES + 10_000);
			sample.memory.heapUsed += growth;
			sample.memory.ownedBytes += growth;
		}
		expect(() => evaluateR10Report(leaking)).toThrow("R10_HEAP_SLOPE_EXCEEDED");

		const missingRebase = syntheticR10Report();
		missingRebase.totalDisplacedRecovered -= 1;
		expect(() => evaluateR10Report(missingRebase)).toThrow("R10_DISPLACED_REBASE_INVALID");

		const noLullRetirements = syntheticR10Report();
		noLullRetirements.creatorLullsMaintained = 0;
		expect(() => evaluateR10Report(noLullRetirements)).toThrow("R10_LULL_RETIREMENT_ABSENT");
	});

	it("gates memory growth after retained history has filled, and still catches a leak", () => {
		// Creator memory in MiB per epoch, measured on a healthy run: it fills until epoch 6 and then levels off.
		const healthy = [63.2, 71.9, 82.1, 85.7, 94.1, 102, 110.6, 111.1, 112.2, 114.2, 113.9];
		const report = (leakPerEpoch: number): ReturnType<typeof syntheticR10Report> => {
			const result = syntheticR10Report(healthy.length - 1);
			for (const [epoch, sample] of result.samples.entries()) {
				const owned = Math.round(((healthy[epoch] ?? 0) + leakPerEpoch * epoch) * 1024 * 1024);
				sample.memory.ownedBytes = owned;
				sample.memory.heapUsed = owned - sample.memory.arrayBuffers;
			}
			return result;
		};
		expect(evaluateR10Report(report(0)).ownedBytesSlope).toBeLessThan(1024 * 1024);
		expect(() => evaluateR10Report(report(1.25))).toThrow("SLOPE_EXCEEDED");
	});

	it(
		"runs 64 genuine Ed25519 writers on one native SQLite V3 room with rotating offline cohorts, rebase, lull retirement, and post-GC heap + proof bounds",
		async () => {
			const epochs = Number(process.env.R10_EPOCHS ?? 8);
			const summary = await runR10Subprocess({
				epochs,
				verbose: process.env.R10_VERBOSE === "1",
			});
			expect(summary.writers).toBe(R10_WRITERS);
			expect(summary.completedTransitions).toBe(epochs);
			expect(summary.totalMovesAdmitted).toBe(R10_WRITERS * (epochs + 1));
			expect(summary.totalOfflineCohortReturns).toBe(R10_OFFLINE_COHORT_SIZE * epochs);
			expect(summary.totalDisplacedRecovered).toBe(R10_DISPLACED_PER_EPOCH * epochs);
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
		},
		Math.max(720_000, Number(process.env.R10_EPOCHS ?? 8) * 105_000)
	);
});
