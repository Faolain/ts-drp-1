/* eslint-disable @typescript-eslint/explicit-function-return-type -- Plain JavaScript catalog builder script. */
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";

import { buildBlueprint, runBlueprintCli } from "../packages/blueprint-toolchain/src/index.js";

const root = "examples/grid";
const temp = mkdtempSync(".zone-build-");
try {
	mkdirSync(temp + "/src");
	const source = readFileSync(root + "/src/zone-spatial.mts", "utf8").split("\nexport const blueprint =")[0];
	writeFileSync(temp + "/src/blueprint.ts", source + "\n");
	const manifest = readFileSync(root + "/blueprint/blueprint.json", "utf8")
		.replace("v3-zone.v2", "v3-zone.v3")
		.replace("ecmascript-2024-sync-v1", "ecmascript-2024-sync-shared-state-v1")
		.replace("signed-creator-v2", "spatial-v3")
		.replace('"version": 2', '"version": 3')
		.replace('"blocks": []', '"blockChunks": []');
	writeFileSync(temp + "/src/blueprint.json", manifest);
	await buildBlueprint(temp + "/src", temp + "/out", "nightly");
	const dir = temp + "/catalog";
	await runBlueprintCli(["catalog", "--directory", dir, "--bundle", temp + "/out"]);
	const hex = (name) => readFileSync(dir + "/" + name).toString("hex");
	const assets = Object.fromEntries(
		readdirSync(dir)
			.filter((n) => n !== "catalog.bin")
			.map((n) => [n, hex(n)])
	);
	writeFileSync(
		root + "/src/zone-spatial-catalog.json",
		JSON.stringify({ catalogBytes: hex("catalog.bin"), assets }, null, "\t") + "\n"
	);
} finally {
	rmSync(temp, { recursive: true, force: true });
}
