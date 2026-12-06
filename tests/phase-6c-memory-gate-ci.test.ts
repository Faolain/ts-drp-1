import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";

import {
	evaluatePhase6cCiSamples,
	PHASE6C_CI_ACTIVE_ROOMS,
	PHASE6C_CI_OBJECT_EPOCHS,
	PHASE6C_CI_OPS_PER_OBJECT,
	PHASE6C_CI_SLOPE_LIMIT_BYTES,
	PHASE6C_CI_SLOPE_START_INDEX,
} from "../scripts/production-hardening/phase-6c-memory-gate.mjs";
import { D110A_ABSOLUTE_LIMIT_BYTES, d110aSemanticDigest } from "./fixtures/phase-6c/retained-heap-contract.js";

const REPOSITORY_ROOT = resolve(import.meta.dirname, "..");

function syntheticInput(): {
	objectResults: Array<{
		appliedWorkloadOperations: number;
		objectId: string;
		postSuccessorState: number;
		preCloseState: number;
	}>;
	samples: Array<{
		activeSuccessors: number;
		appliedWorkloadOperations: number;
		completedObjectEpochs: number;
		eventLoopTurns: number;
		gcTurns: number;
		index: number;
		memory: { arrayBuffers: number; external: number; heapUsed: number; ownedBytes: number; rss: number };
		phase: "during-execution";
	}>;
	semanticDigest: string;
} {
	const objectResults = Array.from({ length: PHASE6C_CI_OBJECT_EPOCHS }, (_, index) => ({
		appliedWorkloadOperations: PHASE6C_CI_OPS_PER_OBJECT,
		objectId: `creator:${index.toString(16).padStart(32, "0")}`,
		postSuccessorState: 3 + PHASE6C_CI_OPS_PER_OBJECT + 1,
		preCloseState: 3 + PHASE6C_CI_OPS_PER_OBJECT,
	}));
	const samples = Array.from({ length: PHASE6C_CI_OBJECT_EPOCHS }, (_, index) => ({
		activeSuccessors: Math.min(index + 1, PHASE6C_CI_ACTIVE_ROOMS),
		appliedWorkloadOperations: (index + 1) * PHASE6C_CI_OPS_PER_OBJECT,
		completedObjectEpochs: index + 1,
		eventLoopTurns: 3,
		gcTurns: 3,
		index,
		memory: {
			arrayBuffers: 2_000_000,
			external: 3_000_000,
			heapUsed: 38_000_000,
			ownedBytes: 40_000_000,
			rss: 80_000_000,
		},
		phase: "during-execution" as const,
	}));
	return { objectResults, samples, semanticDigest: d110aSemanticDigest(objectResults) };
}

describe("Phase 6c memory CI workflow and bounded gate", () => {
	it("replaces retired packages/object with Phase 6c memory gate while preserving fail-on-alert and 8m timeout", () => {
		const raw = readFileSync(resolve(REPOSITORY_ROOT, ".github/workflows/benchmark-memory.yml"), "utf8");
		expect(raw).not.toContain("packages/object");

		const workflow = parse(raw) as {
			jobs: {
				memory: {
					"strategy": {
						matrix: {
							include: Array<{
								command: string;
								id: string;
								label: string;
								run_contract_tests: boolean;
								timeout: string;
							}>;
						};
					};
					"steps": Array<{ name?: string; run?: string; uses?: string; with?: Record<string, unknown> }>;
					"timeout-minutes": number;
				};
			};
		};

		expect(workflow.jobs.memory["timeout-minutes"]).toBe(8);
		const entries = workflow.jobs.memory.strategy.matrix.include;
		expect(entries.some((entry) => entry.id === "object")).toBe(false);
		const phase6c = entries.find((entry) => entry.id === "phase-6c-memory");
		expect(phase6c).toEqual({
			command: "pnpm --silent run benchmark:phase-6c-memory",
			id: "phase-6c-memory",
			label: "Phase 6c retained heap",
			run_contract_tests: true,
			timeout: "4m",
		});

		const compareStep = workflow.jobs.memory.steps.find((step) =>
			step.uses?.startsWith("benchmark-action/github-action-benchmark@")
		);
		expect(compareStep?.with).toMatchObject({
			"alert-threshold": "130%",
			"fail-on-alert": true,
			"tool": "customSmallerIsBetter",
		});

		const contractStep = workflow.jobs.memory.steps.find((step) =>
			step.run?.includes("tests/phase-6c-retained-heap-red.test.ts")
		);
		expect(contractStep).toBeDefined();
	});

	it("evaluates bounded Phase 6c samples and emits customSmallerIsBetter benchmark entries", () => {
		const input = syntheticInput();
		const result = evaluatePhase6cCiSamples(input);
		expect(result.heapSlope).toBe(0);
		expect(result.arrayBufferSlope).toBe(0);
		expect(result.ownedBytesSlope).toBe(0);
		expect(result.benchmarks).toHaveLength(3);
		for (const entry of result.benchmarks) {
			expect(entry).toMatchObject({
				extra: expect.stringContaining(`window=${PHASE6C_CI_ACTIVE_ROOMS}`),
				name: expect.stringContaining("Phase 6c post-GC"),
				range: expect.stringMatching(/^±\d+\.\d{2}%$/u),
				unit: "MB",
				value: expect.any(Number),
			});
			expect(entry.value).toBeGreaterThan(0);
		}
	});

	it("fails closed on semantic digest drift, absolute ceiling breach, window drop, or steady-state slope leak", () => {
		const digestBad = syntheticInput();
		digestBad.semanticDigest = "0".repeat(64);
		expect(() => evaluatePhase6cCiSamples(digestBad)).toThrow("PHASE6C_CI_SEMANTIC_DIGEST_INVALID");

		const absBad = syntheticInput();
		const absSample = absBad.samples[PHASE6C_CI_SLOPE_START_INDEX];
		expect(absSample).toBeDefined();
		if (absSample !== undefined) {
			absSample.memory.heapUsed = D110A_ABSOLUTE_LIMIT_BYTES;
			absSample.memory.ownedBytes = D110A_ABSOLUTE_LIMIT_BYTES + 2_000_000;
		}
		expect(() => evaluatePhase6cCiSamples(absBad)).toThrow("PHASE6C_CI_HEAP_ABSOLUTE_EXCEEDED");

		const windowBad = syntheticInput();
		const windowSample = windowBad.samples[PHASE6C_CI_SLOPE_START_INDEX];
		expect(windowSample).toBeDefined();
		if (windowSample !== undefined) {
			windowSample.activeSuccessors = PHASE6C_CI_ACTIVE_ROOMS - 1;
		}
		expect(() => evaluatePhase6cCiSamples(windowBad)).toThrow("PHASE6C_CI_STEADY_WINDOW_INVALID");

		const leakBad = syntheticInput();
		for (const sample of leakBad.samples) {
			const growth = sample.index * (PHASE6C_CI_SLOPE_LIMIT_BYTES + 256 * 1024);
			sample.memory.heapUsed += growth;
			sample.memory.ownedBytes += growth;
		}
		expect(() => evaluatePhase6cCiSamples(leakBad)).toThrow(/PHASE6C_CI_HEAP_SLOPE_EXCEEDED/u);
	});
});
