import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { expect, it } from "vitest";

import { DurationShardSequencer, readWeights } from "../scripts/vitest-shard-sequencer.mjs";

it("routes browser suites to shard 1 and covers every non-long file once across pools", async () => {
	const { table, longFiles } = readWeights();
	const project = { name: "root" };
	const root = resolve(import.meta.dirname, "..");
	const paths = new Set<string>([...Object.keys(table), ...longFiles, "tests/unmeasured.test.ts"]);
	const files = [...paths].map((path) => ({ moduleId: resolve(root, path), project }));
	const shards = await Promise.all(
		Array.from({ length: 28 }, async (_, shard) => {
			const sequencer = new DurationShardSequencer({ config: { shard: { index: shard + 1, count: 28 } } });
			const first = await sequencer.shard(files.slice(0, 500));
			const second = await sequencer.shard(files.slice(500));
			return [...first, ...second].map((file) => file.moduleId);
		})
	);
	for (const path of longFiles) expect(existsSync(resolve(root, path)), path).toBe(true);
	expect(shards.flat().sort()).toEqual(
		[...paths]
			.filter((path) => !longFiles.has(path))
			.map((path) => resolve(root, path))
			.sort()
	);
	for (const path of [
		"tests/protocol-v3-blueprint-conformance-0j-c.test.ts",
		"tests/track-p2-c-control-selection-corrective-red.test.ts",
		"tests/track-p2-c-generic-conformance-red.test.ts",
		"tests/track-p2-e-guide-integration-red.test.ts",
	])
		expect(shards[0]).toContain(resolve(root, path));
});
