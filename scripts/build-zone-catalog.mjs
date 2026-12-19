/* eslint-disable @typescript-eslint/explicit-function-return-type -- Plain JavaScript catalog builder script. */
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";

import { buildBlueprint, runBlueprintCli } from "../packages/blueprint-toolchain/src/index.js";

const root = "examples/grid";
const sourceDir = root + "/spatial-blueprint";
const temp = mkdtempSync(".zone-build-");
try {
	await buildBlueprint(sourceDir, temp + "/out", "nightly");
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
