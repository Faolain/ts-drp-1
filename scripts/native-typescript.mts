#!/usr/bin/env node
import { nativeCompiler } from "drp-native-compiler";
import { spawn } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { availableParallelism, tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

import { workspacePackageDirectories } from "./check-workspace-cycles.mjs";

const root = fileURLToPath(new URL("../", import.meta.url));

// Keep fixture audits and package-specific project selections in sync with pnpm.
function projects(
	directory: string,
	scripts: Record<string, string>,
	name = "typecheck",
	seen: string[] = []
): string[] {
	if (seen.includes(name)) throw new Error(`Recursive script at ${directory}: ${name}`);
	return scripts[name].split(/\s*&&\s*/).flatMap((command) => {
		const nested = /^pnpm (?:run )?(typecheck:[\w-]+)$/.exec(command);
		if (nested) return projects(directory, scripts, nested[1], [...seen, name]);
		const match = /^(?:drp-)?tsc(?: --noEmit)?(?: (?:-p|--project) ([\w./-]+))?$/.exec(command);
		if (!match) throw new Error(`Unsupported typecheck command at ${directory}: ${command}`);
		return path.resolve(directory, match[1] ?? "tsconfig.json");
	});
}

const queue = workspacePackageDirectories(root).flatMap((directory) => {
	const { scripts }: { scripts?: Record<string, string> } = JSON.parse(
		readFileSync(path.join(directory, "package.json"), "utf8")
	);
	return scripts?.typecheck ? projects(directory, scripts) : [];
});
if (!queue.length) throw new Error("No workspace typecheck projects");
// The large source-level projects determine the tail latency on smaller CI machines.
queue.sort((a, b) => Number(b.endsWith("tsconfig.typecheck.json")) - Number(a.endsWith("tsconfig.typecheck.json")));
const { values } = parseArgs({ options: { legacy: { type: "boolean" }, jobs: { type: "string" } } });
const legacy = values.legacy;
const jobs = Number(values.jobs ?? Math.min(4, availableParallelism()));
if (!Number.isSafeInteger(jobs) || jobs < 1) throw new Error("Invalid job count");
const compiler = legacy ? path.join(root, "node_modules", "typescript", "bin/tsc") : nativeCompiler;
const temp = mkdtempSync(path.join(tmpdir(), "drp-typecheck-"));
const start = performance.now();
let failures = 0;
let next = 0;
async function worker(): Promise<void> {
	while (next < queue.length) {
		const index = next++;
		const config = queue[index];
		const args = [
			compiler,
			"-p",
			config,
			"--pretty",
			"false",
			"--noEmit",
			"--incremental",
			"--tsBuildInfoFile",
			path.join(temp, String(index)),
		];
		const before = performance.now();
		const child = spawn(process.execPath, args, {
			cwd: root,
			env: {
				...process.env,
				GOMAXPROCS: process.env.GOMAXPROCS ?? String(Math.max(1, Math.floor(availableParallelism() / jobs))),
			},
			stdio: ["ignore", "pipe", "pipe"],
		});
		let output = "";
		for (const stream of [child.stdout, child.stderr])
			stream.setEncoding("utf8").on("data", (chunk: string) => (output += chunk));
		const code = await new Promise((resolve) => {
			child.on("error", (error) => (output += error.message));
			child.on("close", resolve);
		});
		if (code !== 0) failures++;
		console.log(
			`${code === 0 ? "PASS" : "FAIL"} ${path.relative(root, config)} ${Math.round(performance.now() - before)}ms`
		);
		if (output) process.stdout.write(output);
	}
}
try {
	await Promise.all(Array.from({ length: Math.min(jobs, queue.length) }, worker));
} finally {
	rmSync(temp, { recursive: true, force: true });
}
console.log(`${failures}/${queue.length} failed in ${Math.round(performance.now() - start)}ms`);
if (failures) process.exitCode = 1;
