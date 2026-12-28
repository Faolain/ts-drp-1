import { readFile } from "node:fs/promises";

import { budget } from "../tests/fixtures/crimson/budget.js";

const [mode, path, ...extra] = process.argv.slice(2);
if ((mode !== "natural" && mode !== "forced") || !path || extra.length)
	throw new Error("Usage: pnpm tsx scripts/check-crimson-budget.ts natural|forced TRACE");
const report = budget(mode, JSON.parse(await readFile(path, "utf8")));
console.log(JSON.stringify(report, null, 2));
if (report.failures.length) process.exitCode = 1;
