// Offline ownership partition. No workload imports or project runtime dependencies.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { createReadStream, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";

import { partition } from "./grid-heap-partition.mts";

export { disjointAnchors, partition } from "./grid-heap-partition.mts";

if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) {
	const [dependencyRoot, snapshotPath, outputPath, ...ids] = process.argv.slice(2);
	assert.ok(
		dependencyRoot && snapshotPath && outputPath && ids.length,
		"usage: node grid-heap-store-ownership.mjs <isolated MemLab root> <snapshot> <exclusive output.json> <current factory node IDs...>"
	);
	const require = createRequire(resolve(dependencyRoot, "package.json"));
	const identity = require("@memlab/heap-analysis/package.json");
	assert.equal(identity.version, "2.0.5");
	const hash = createHash("sha256");
	for await (const chunk of createReadStream(snapshotPath)) hash.update(chunk);
	const heap = await require("@memlab/heap-analysis").getFullHeapFromFile(snapshotPath);
	const output = {
		snapshotPath: resolve(snapshotPath),
		snapshotHash: hash.digest("hex"),
		analyzer: {
			name: identity.name,
			version: identity.version,
			dependencyLockHash: createHash("sha256")
				.update(readFileSync(resolve(dependencyRoot, "package-lock.json")))
				.digest("hex"),
		},
		...partition(heap, ids.map(Number)),
	};
	writeFileSync(outputPath, `${JSON.stringify(output, null, 2)}\n`, { flag: "wx" });
	console.log(
		JSON.stringify({
			outputPath,
			rows: output.rows.length,
			attributedGraphBytes: output.attributedGraphBytes,
			gaps: output.gaps.length,
		})
	);
}
