#!/usr/bin/env node

/* eslint-disable @typescript-eslint/explicit-function-return-type */

// Governed freeze job: the change-control step of a freeze workflow (decision rows 188-195, rule of row 187).
// usage: governed-freeze-job.mjs <policy-path> <base-revision> <required-protected-path>...
// Runs the row 187 evaluator (governed-freeze.mjs) for HEAD against its merge base with <base-revision>, and requires the
// policy to protect the evaluator, this runner and every listed path (the job's workflow, checkers and their policies),
// so a policy can never silently stop protecting the job that runs it. Only Node built-ins and git are used: freeze
// workflows that forbid `pnpm install` can run it.

import { execFileSync } from "node:child_process";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

export const GOVERNED_FREEZE_JOB_PATH = "packages/protocol-v3/scripts/governed-freeze-job.mjs";

try {
	const [policyPath, base, ...required] = process.argv.slice(2);
	if (policyPath === undefined || base === undefined || base === "" || required.length === 0) {
		throw new Error("usage: governed-freeze-job.mjs <policy-path> <base-revision> <required-protected-path>...");
	}
	const repositoryRoot = execFileSync("git", ["rev-parse", "--show-toplevel"], { stdio: ["ignore", "pipe", "pipe"] })
		.toString("utf8")
		.trim();
	const { GOVERNED_FREEZE_EVALUATOR_PATH, requireGovernedFreeze } = await import(
		pathToFileURL(join(repositoryRoot, "packages/protocol-v3/scripts/governed-freeze.mjs")).href
	);
	const evaluation = requireGovernedFreeze({
		repositoryRoot,
		policyPath,
		base,
		requiredProtected: [...new Set([GOVERNED_FREEZE_EVALUATOR_PATH, GOVERNED_FREEZE_JOB_PATH, ...required])],
	});
	const version = evaluation.newEntries.at(-1)?.version;
	process.stdout.write(
		`governed freeze passed: ${policyPath} (${evaluation.mergeBase.slice(0, 12)}..HEAD, ${evaluation.changed.length} protected files changed, policy version ${version ?? "unchanged"})\n`
	);
} catch (error) {
	process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
	process.exitCode = 1;
}
