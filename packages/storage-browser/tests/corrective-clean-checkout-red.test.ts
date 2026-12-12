import { execFile, execFileSync, spawnSync, type SpawnSyncReturns } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify, stripVTControlCharacters } from "node:util";
import { describe, expect, it } from "vitest";

const REPOSITORY_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");
const CLEAN_SNAPSHOT_CHILD = "PHASE_2B_CLEAN_SNAPSHOT_CHILD";
const PACKAGE_GATE_TIMEOUT_MS = 480_000;
const CORRECTIVE_FILES = Object.freeze([
	"packages/storage-browser/tests/corrective-clean-checkout-red.test.ts",
	"packages/storage-browser/tests/corrective-failure-finalization-red.test.ts",
	"packages/storage-browser/tests/corrective-persisted-artifacts-red.test.ts",
	"packages/storage-browser/tests/fixtures/run-finalizer.ts",
	"packages/storage-browser/tests/fixtures/corrective-artifact-fixtures.ts",
]);

it.skipIf(process.env[CLEAN_SNAPSHOT_CHILD] === "1")(
	"runs the default storage-browser Vitest package gate from tracked files without campaign logs",
	async () => {
		const temporaryRoot = fs.mkdtempSync(path.join(os.tmpdir(), "phase-2b-clean-vitest-"));
		const snapshotRoot = path.join(temporaryRoot, "snapshot");
		fs.mkdirSync(snapshotRoot);
		try {
			// Tracked files without the committed campaign logs (over 1 GB of
			// .logs evidence would overflow any reasonable buffer).
			const archive = execFileSync(
				"git",
				["archive", "--format=tar", "HEAD", "--", ".", ":(exclude).logs", ":(exclude)**/.logs/**"],
				{
					cwd: REPOSITORY_ROOT,
					maxBuffer: 128 * 1024 * 1024,
				}
			);
			const extracted = spawnSync("tar", ["-xf", "-", "-C", snapshotRoot], {
				input: archive,
				encoding: "utf8",
			});
			expect(extracted.status, extracted.stderr).toBe(0);
			for (const relativePath of CORRECTIVE_FILES) {
				const destination = path.join(snapshotRoot, relativePath);
				fs.mkdirSync(path.dirname(destination), { recursive: true });
				fs.copyFileSync(path.join(REPOSITORY_ROOT, relativePath), destination);
			}
			fs.rmSync(path.join(snapshotRoot, "packages/storage-browser/tests/fixtures/corrective-run-finalizer.ts"), {
				force: true,
			});

			fs.symlinkSync(path.join(REPOSITORY_ROOT, "node_modules"), path.join(snapshotRoot, "node_modules"), "dir");
			for (const scope of ["examples", "packages"] as const) {
				const sourceScope = path.join(REPOSITORY_ROOT, scope);
				for (const entry of fs.readdirSync(sourceScope, { withFileTypes: true })) {
					if (!entry.isDirectory()) continue;
					const sourceNodeModules = path.join(sourceScope, entry.name, "node_modules");
					if (!fs.existsSync(sourceNodeModules)) continue;
					const snapshotPackage = path.join(snapshotRoot, scope, entry.name);
					fs.mkdirSync(snapshotPackage, { recursive: true });
					fs.symlinkSync(sourceNodeModules, path.join(snapshotPackage, "node_modules"), "dir");
				}
			}
			// The Phase 6b browser entry imports this package's built declarations. Generate them
			// from the snapshot so the ownership check can type-check the entire original program.
			const packageRoot = path.join(snapshotRoot, "packages/storage-browser");
			await promisify(execFile)("pnpm", ["--dir", packageRoot, "build"], { timeout: 90_000 });
			const result = await new Promise<PackageGateChildResult>((resolve) => {
				// Keep the Vitest worker responsive for the entire nested run. pnpm can turn
				// a timeout's SIGTERM into status 0, so track the timeout independently.
				const child = execFile(
					"pnpm",
					["--dir", packageRoot, "test"],
					{ encoding: "utf8", env: { ...process.env, [CLEAN_SNAPSHOT_CHILD]: "1" } },
					(error, stdout, stderr) => {
						clearTimeout(timer);
						resolve({
							error: timeoutError ?? error ?? undefined,
							signal: child.signalCode,
							status: child.exitCode,
							stderr,
							stdout,
						});
					}
				);
				let timeoutError: Error | undefined;
				const timer = setTimeout(() => {
					timeoutError = Object.assign(new Error("package gate timed out"), { code: "ETIMEDOUT" });
					child.kill();
				}, PACKAGE_GATE_TIMEOUT_MS);
			});
			const diagnostic = [result.stdout, result.stderr].filter(Boolean).join("\n");
			expect(classifyPackageGateChild(result, PACKAGE_GATE_TIMEOUT_MS), diagnostic).toEqual({ passed: true });
		} finally {
			fs.rmSync(temporaryRoot, { recursive: true, force: true });
		}
	},
	PACKAGE_GATE_TIMEOUT_MS + 110_000
);

type PackageGateChildResult = Pick<SpawnSyncReturns<string>, "error" | "signal" | "status" | "stderr" | "stdout">;
type PackageGateChildVerdict = { readonly passed: true } | { readonly passed: false; readonly reason: string };

/**
 * Decides whether the package gate child run counts as a pass. Only a child that
 * finished on its own, exited 0 and printed a clean Vitest summary passes: a
 * timeout can come back as `{ status: 0, error: ETIMEDOUT }` once pnpm
 * has turned the SIGTERM into a clean exit, so the exit status alone is not
 * evidence that the gate ran to completion.
 * @param result - the result of the package gate child
 * @param timeoutMs - the timeout the child was spawned with, for the refusal message
 * @returns `{ passed: true }`, or `{ passed: false, reason }` naming why the run is not a pass
 */
function classifyPackageGateChild(result: PackageGateChildResult, timeoutMs: number): PackageGateChildVerdict {
	const exit = `exit status ${String(result.status)}, signal ${String(result.signal)}`;
	const errorCode = (result.error as NodeJS.ErrnoException | undefined)?.code;
	if (errorCode === "ETIMEDOUT") {
		return {
			passed: false,
			reason: `package gate child timed out after ${timeoutMs} ms (${exit}); a gate that did not finish is not a pass`,
		};
	}
	if (result.error !== undefined) {
		return {
			passed: false,
			reason: `package gate child failed to run: ${errorCode ?? "error"} ${result.error.message} (${exit})`,
		};
	}
	if (result.signal !== null) {
		return { passed: false, reason: `package gate child was killed by signal ${result.signal} (${exit})` };
	}
	if (result.status !== 0) {
		return { passed: false, reason: `package gate child exited with status ${String(result.status)}` };
	}
	const lines = stripVTControlCharacters(result.stdout ?? "").split("\n");
	const summaryLine = (label: string): string | undefined =>
		lines.findLast((line) => line.trimStart().startsWith(`${label} `));
	const testFiles = summaryLine("Test Files");
	const tests = summaryLine("Tests");
	if (testFiles === undefined || tests === undefined || !/\d+ passed/.test(testFiles)) {
		return {
			passed: false,
			reason: "package gate child exited 0 but printed no Vitest summary with passing test files",
		};
	}
	const errors = summaryLine("Errors");
	for (const line of [testFiles, tests, errors]) {
		if (line !== undefined && (/\d+ failed/.test(line) || /\d+ errors?/.test(line))) {
			return { passed: false, reason: `package gate child exited 0 but its Vitest summary reports: ${line.trim()}` };
		}
	}
	return { passed: true };
}

describe("package gate child classification", () => {
	const PASSING_SUMMARY = [
		"",
		" Test Files  57 passed | 2 skipped (59)",
		"      Tests  812 passed | 54 skipped (866)",
		"   Start at  09:41:19",
		"   Duration  94.12s",
		"",
	].join("\n");
	const timedOut = (): Error => Object.assign(new Error("spawnSync pnpm ETIMEDOUT"), { code: "ETIMEDOUT" });
	const child = (overrides: Partial<PackageGateChildResult>): PackageGateChildResult => ({
		error: undefined,
		signal: null,
		status: 0,
		stderr: "",
		stdout: PASSING_SUMMARY,
		...overrides,
	});
	const reasonOf = (verdict: PackageGateChildVerdict): string => (verdict.passed ? "" : verdict.reason);

	it("passes a child that exited 0 with a passing Vitest summary", () => {
		expect(classifyPackageGateChild(child({}), PACKAGE_GATE_TIMEOUT_MS)).toEqual({ passed: true });
	});

	it("fails a child that hit the timeout even when it then exited 0", () => {
		const verdict = classifyPackageGateChild(
			child({ error: timedOut(), stdout: " RUN  v3.1.1 /snapshot\n" }),
			PACKAGE_GATE_TIMEOUT_MS
		);
		expect(verdict.passed).toBe(false);
		expect(reasonOf(verdict)).toContain(`timed out after ${PACKAGE_GATE_TIMEOUT_MS} ms`);
	});

	it("fails a child that hit the timeout even when a passing summary was already printed", () => {
		const verdict = classifyPackageGateChild(child({ error: timedOut() }), PACKAGE_GATE_TIMEOUT_MS);
		expect(verdict.passed).toBe(false);
		expect(reasonOf(verdict)).toContain(`timed out after ${PACKAGE_GATE_TIMEOUT_MS} ms`);
	});

	it("fails a child that was killed by a signal", () => {
		const verdict = classifyPackageGateChild(child({ signal: "SIGTERM", status: null }), PACKAGE_GATE_TIMEOUT_MS);
		expect(verdict.passed).toBe(false);
		expect(reasonOf(verdict)).toMatch(/signal SIGTERM/);
	});

	it("fails a child that could not be spawned", () => {
		const spawnError = Object.assign(new Error("spawnSync pnpm ENOENT"), { code: "ENOENT" });
		const verdict = classifyPackageGateChild(child({ error: spawnError, status: null }), PACKAGE_GATE_TIMEOUT_MS);
		expect(verdict.passed).toBe(false);
		expect(reasonOf(verdict)).toMatch(/ENOENT/);
	});

	it("fails a child that exited non-zero", () => {
		const verdict = classifyPackageGateChild(child({ status: 1 }), PACKAGE_GATE_TIMEOUT_MS);
		expect(verdict.passed).toBe(false);
		expect(reasonOf(verdict)).toMatch(/status 1/);
	});

	it("fails a child that exited 0 without printing a Vitest summary", () => {
		const verdict = classifyPackageGateChild(child({ stdout: " RUN  v3.1.1 /snapshot\n" }), PACKAGE_GATE_TIMEOUT_MS);
		expect(verdict.passed).toBe(false);
		expect(reasonOf(verdict)).toMatch(/no Vitest summary/);
	});

	it("fails a child that exited 0 while its Vitest summary reports failures or errors", () => {
		const failedFiles = PASSING_SUMMARY.replace("57 passed", "1 failed | 56 passed");
		const failedTests = PASSING_SUMMARY.replace("812 passed", "1 failed | 811 passed");
		const errors = PASSING_SUMMARY.replace("   Start at", "     Errors  1 error\n   Start at");
		for (const stdout of [failedFiles, failedTests, errors]) {
			const verdict = classifyPackageGateChild(child({ stdout }), PACKAGE_GATE_TIMEOUT_MS);
			expect(verdict.passed, stdout).toBe(false);
			expect(reasonOf(verdict), stdout).toMatch(/summary reports/);
		}
	});

	it("reads the summary through ANSI colour codes", () => {
		const coloured = PASSING_SUMMARY.replace("Test Files", "\u001b[2mTest Files\u001b[22m").replace(
			"57 passed",
			"\u001b[1m\u001b[32m57 passed\u001b[39m\u001b[22m"
		);
		expect(classifyPackageGateChild(child({ stdout: coloured }), PACKAGE_GATE_TIMEOUT_MS)).toEqual({ passed: true });
	});
});
