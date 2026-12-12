#!/usr/bin/env node
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync } from "node:fs";
import { devNull, tmpdir } from "node:os";
import { join, relative } from "node:path";
import { pathToFileURL } from "node:url";

import { historicalProtocolV3Tests } from "./protocol-v3-history-files.mjs";

// Decision row 189 preserves these tests and their original registry, grammar,
// codec and bootstrap assumptions. The governed checks on HEAD remain separate.
const landing = "aaebf1de3dc198d396296d43a6afb03cb1ac984e";
const root = join(import.meta.dirname, "..");

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
	const args = process.argv.slice(2);
	if (args.length === 1 && args[0] === "--list") {
		console.log(JSON.stringify(historicalProtocolV3Tests));
	} else if (args.length === 0) {
		const scratch = mkdtempSync(join(realpathSync(tmpdir()), "protocol-v3-history-"));
		try {
			const env = { ...process.env };
			for (const key of execFileSync("git", ["rev-parse", "--local-env-vars"], { encoding: "utf8" })
				.trim()
				.split("\n")) {
				delete env[key];
			}
			const options = { cwd: scratch, env, stdio: "inherit" };

			// e3 archives HEAD as the exact frozen-v2 base. The working tree must
			// contain the atomic v3 landing, with its parent still checked out.
			// A local clone borrows objects without writing a worktree to the source.
			execFileSync("git", ["clone", "--quiet", "--shared", "--no-checkout", root, "."], options);
			execFileSync("git", ["checkout", "--quiet", "--detach", landing + "^"], options);
			execFileSync("git", ["restore", "--source=" + landing, "--worktree", "--", "."], options);
			for (const file of historicalProtocolV3Tests) {
				const current = join(root, file);
				assert.equal(realpathSync(current), current, "Expected a regular test file: " + file);
				assert.ok(readFileSync(current).equals(readFileSync(join(scratch, file))), "Historical test changed: " + file);
			}

			// Reuse installed tools. The opaque v2 differential pins the exact
			// compiled canonical artifact and its resolved path inside this tree.
			for (const directory of [
				"",
				"examples/grid",
				"examples/local-bootstrap",
				"examples/canvas",
				"examples/chat",
				"packages/canonical",
			]) {
				symlinkSync(join(root, directory, "node_modules"), join(scratch, directory, "node_modules"), "dir");
			}
			const scope = join(scratch, "packages/protocol-v2/node_modules/@ts-drp");
			mkdirSync(scope, { recursive: true });
			symlinkSync(join(scratch, "packages/canonical"), join(scope, "canonical"), "dir");
			execFileSync("pnpm", ["exec", "tsc", "-b", "packages/canonical/tsconfig.build.json"], options);

			const testEnv = {
				...env,
				// e3 makes disposable commits. Keep machine-specific hooks and
				// signing settings out of those repositories.
				GIT_CONFIG_GLOBAL: devNull,
				GIT_CONFIG_NOSYSTEM: "1",
				// d starts hundreds of one-request Node processes in sequence. Share
				// only compiled code within this replay and keep per-process pools small.
				NODE_COMPILE_CACHE: join(scratch, ".git", "node-compile-cache"),
				NODE_OPTIONS: [env.NODE_OPTIONS, "--v8-pool-size=1"].filter(Boolean).join(" "),
				UV_THREADPOOL_SIZE: "1",
			};
			const report = join(scratch, "history-results.json");
			execFileSync(
				"pnpm",
				[
					"exec",
					"vitest",
					"run",
					"--coverage.enabled=false",
					"--minWorkers=1",
					"--maxWorkers=1",
					// The governance cases each reconstruct a Git tree. Allow time for that
					// setup while retaining the frozen peer and differential deadlines.
					"--testTimeout=60000",
					"--reporter=default",
					"--reporter=json",
					"--outputFile.json=" + report,
					...historicalProtocolV3Tests,
				],
				{ ...options, env: testEnv }
			);
			const results = JSON.parse(readFileSync(report, "utf8"));
			assert.deepEqual(
				results.testResults.map(({ name }) => relative(scratch, name)).sort(),
				historicalProtocolV3Tests
			);
			assert.equal(results.numTotalTests, 48);
			assert.equal(results.numPassedTests, 48);
		} finally {
			rmSync(scratch, { recursive: true, force: true });
		}
	} else {
		throw new Error("usage: node scripts/test-protocol-v3-history.mjs [--list]");
	}
}
