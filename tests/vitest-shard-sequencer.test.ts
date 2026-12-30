import { existsSync, readFileSync } from "node:fs";
import { relative, resolve } from "node:path";
import { expect, it } from "vitest";

import { historicalProtocolV3Tests } from "../scripts/protocol-v3-history-files.mjs";
import { DurationShardSequencer, readWeights, staleWeights } from "../scripts/vitest-shard-sequencer.mjs";

it("isolates browser and timing checks on shard 1 and covers each file once across shards, long tests and history", async () => {
	const { table, longFiles } = readWeights();
	const project = { name: "root" };
	const root = resolve(import.meta.dirname, "..");
	const paths = new Set<string>([
		...Object.keys(table),
		...longFiles,
		...historicalProtocolV3Tests,
		"tests/unmeasured.test.ts",
	]);
	const files = [...paths].map((path) => ({ moduleId: resolve(root, path), project }));
	const shards = await Promise.all(
		Array.from({ length: 28 }, async (_, shard) => {
			const sequencer = new DurationShardSequencer({ config: { shard: { index: shard + 1, count: 28 } } });
			const first = await sequencer.shard(files.slice(0, 500));
			const second = await sequencer.shard(files.slice(500));
			return [...first, ...second].map((file) => file.moduleId);
		})
	);
	for (const path of [
		"tests/app-rollover-catch-up-convergence-native.test.ts",
		"tests/phase-3h-v3-terminal-transition-red.test.ts",
		"tests/phase-6b-d110c-0c1f5b-integration-red.test.ts",
		"tests/phase-6b-d110c-0c1k-w0-runtime-red.test.ts",
	])
		expect(longFiles.has(path), path).toBe(true);
	for (const path of Object.keys(table)) expect(existsSync(resolve(root, path)), path).toBe(true);
	const dedicated = [...longFiles, ...historicalProtocolV3Tests];
	for (const path of dedicated) expect(existsSync(resolve(root, path)), path).toBe(true);
	const maxSingleFileSeconds = Math.max(
		...shards
			.slice(1)
			.flat()
			.map((moduleId) => table[relative(root, moduleId).split("\\").join("/")] ?? 0)
	);
	expect(maxSingleFileSeconds).toBeLessThan(600);
	expect([...shards.flat(), ...dedicated.map((path) => resolve(root, path))].sort()).toEqual(
		[...paths].map((path) => resolve(root, path)).sort()
	);
	const workflow = readFileSync(resolve(root, ".github/workflows/test.yml"), "utf8");
	const history = workflow.split("\n  history:\n")[1]?.split("\n  tests:\n")[0];
	expect(history).toContain("fetch-depth: 0");
	expect(history).toContain("- run: node scripts/test-protocol-v3-history.mjs");
	const serial = [
		"tests/app-rollover-rebase-chain-skip-native.part5.test.ts",
		"tests/phase-6b-d110c-0c1f5b0u-room-runtime-red.test.ts",
		"tests/protocol-v3-blueprint-conformance-0j-c.test.ts",
		"tests/track-p2-a-authoring-emitter-lint-red.test.ts",
		"tests/track-p2-c-control-selection-corrective-red.test.ts",
		"tests/track-p2-c-generic-conformance-red.test.ts",
		"tests/track-p2-e-guide-integration-red.test.ts",
		"tests/writer-offpath-post-retirement-turnover-native.test.ts",
	].map((path) => resolve(root, path));
	expect(shards[0].sort()).toEqual(serial.sort());
	const local = new DurationShardSequencer({ config: { shard: { index: 1, count: 1 } } });
	expect((await local.shard(files)).map((file) => file.moduleId).sort()).toEqual(shards.flat().sort());
});

it("reports the weights that hide a long file and nothing for a slow runner", () => {
	const weights = { table: { listed: 100, stale: 28, quick: 1 }, median: 0.8, longFiles: new Set(["long"]) };
	const measured = { listed: 165, stale: 101, quick: 30, missing: 326, long: 900 };
	expect(staleWeights(measured, weights)).toEqual([
		{ path: "missing", measured: 326, weight: 0.8, listed: false },
		{ path: "stale", measured: 101, weight: 28, listed: true },
	]);
});
