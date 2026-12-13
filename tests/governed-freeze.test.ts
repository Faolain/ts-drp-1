// Decision row 187: the governed freeze gate. "No broken states": an unpinned change to a protected file fails, a
// pinned change whose policy change cites a decision row passes, and the production freeze jobs (artifact profile,
// numeric determinism v1 + successor v2) run from the head and enforce exactly that.
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { setImmediate } from "node:timers/promises";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";

import {
	decisionRowsOf,
	evaluateGovernedFreeze,
	evaluateRepositoryGovernedFreeze,
} from "../packages/protocol-v3/scripts/governed-freeze.mjs";

const ROOT = resolve(import.meta.dirname, "..");
const ARTIFACT_POLICY = "packages/protocol-v3/conformance/governed-freeze/blueprint-artifact-profile.json";
const NUMERIC_POLICY = "packages/protocol-v3/conformance/governed-freeze/blueprint-numeric-determinism.json";
const ARTIFACT_CHECKER = "packages/protocol-v3/scripts/check-blueprint-artifact-profile-freeze.mjs";
const NUMERIC_CHECKER = "packages/protocol-v3/conformance/blueprint-numeric-determinism-successor-v2/check-freeze.mjs";
const DECISION_LOG = "docs/realtime-latency/README.md";
const GOVERNING_ROW = 186;
const TEMP_CLEANUP_RM_OPTIONS = Object.freeze({
	force: true,
	maxRetries: 8,
	recursive: true,
	retryDelay: 50,
});

interface GovernedPolicy {
	schemaVersion: string;
	gate: string;
	decisionLog: string;
	version: number;
	protected: Record<string, string>;
	history: { version: number; row: number; paths: string[]; reason: string }[];
}

function sha256(bytes: Buffer | string): string {
	return createHash("sha256").update(bytes).digest("hex");
}

function git(root: string, ...args: string[]): string {
	return execFileSync(
		"git",
		[
			"-c",
			"commit.gpgsign=false",
			"-c",
			"gc.auto=0",
			"-c",
			"gc.autoDetach=false",
			"-c",
			"user.name=gate",
			"-c",
			"user.email=gate@example.invalid",
			...args,
		],
		{
			cwd: root,
			encoding: "utf8",
			maxBuffer: 64 * 1024 * 1024,
			stdio: ["ignore", "pipe", "pipe"],
		}
	).trim();
}

function readJson<T>(root: string, path: string): T {
	return JSON.parse(readFileSync(join(root, path), "utf8")) as T;
}

function writeJson(root: string, path: string, value: unknown): void {
	writeFileSync(join(root, path), `${JSON.stringify(value, null, "\t")}\n`);
}

function policyOf(protectedMap: Record<string, string>, history: GovernedPolicy["history"]): GovernedPolicy {
	return {
		schemaVersion: "ts-drp-governed-freeze-v1",
		gate: "unit",
		decisionLog: "docs/log.md",
		version: history.length,
		protected: Object.fromEntries(Object.entries(protectedMap).sort(([a], [b]) => (a < b ? -1 : 1))),
		history,
	};
}

describe("governed freeze evaluator (pure)", () => {
	const a = "a".repeat(64);
	const b = "b".repeat(64);
	const v1 = policyOf({ "src/x.js": a }, [{ version: 1, row: 7, paths: ["src/x.js"], reason: "adopt" }]);
	const base = { policy: v1, policySha256: "1".repeat(64), digests: { "src/x.js": a } };

	it("reads the decision rows from the decision table only", () => {
		const log = [
			"| # | Decision | By | Why | Result |",
			"|---|---|---|---|---|",
			"| 7 | x | y | z | w |",
			"| 12 | x | y | z | w |",
			"",
			"| Commit | Subject |",
			"| 99 | not a decision |",
		].join("\n");
		expect(decisionRowsOf(log)).toEqual([7, 12]);
	});

	it("accepts an unchanged closure and refuses an unpinned change", () => {
		expect(evaluateGovernedFreeze({ policyPath: "p.json", base, head: base, rows: [7] }).accepted).toBe(true);
		const unpinned = evaluateGovernedFreeze({
			policyPath: "p.json",
			base,
			head: { ...base, digests: { "src/x.js": b } },
			rows: [7],
		});
		expect(unpinned.accepted).toBe(false);
		expect(unpinned.errors.join("\n")).toMatch(/differs from its pin: src\/x\.js/u);
	});

	it("refuses a re-pin without a new history entry, and an entry citing a row the log does not hold", () => {
		const repinned = { ...v1, protected: { "src/x.js": b } };
		const noEntry = evaluateGovernedFreeze({
			policyPath: "p.json",
			base,
			head: { policy: repinned, policySha256: "2".repeat(64), digests: { "src/x.js": b } },
			rows: [7, 8],
		});
		expect(noEntry.accepted).toBe(false);
		expect(noEntry.errors.join("\n")).toMatch(/without a new version/u);
		const v2 = policyOf({ "src/x.js": b }, [...v1.history, { version: 2, row: 8, paths: ["src/x.js"], reason: "r" }]);
		const head = { policy: v2, policySha256: "2".repeat(64), digests: { "src/x.js": b } };
		const missingRow = evaluateGovernedFreeze({ policyPath: "p.json", base, head, rows: [7] });
		expect(missingRow.accepted).toBe(false);
		expect(missingRow.errors.join("\n")).toMatch(/cites row 8, which is not a decision row/u);
		expect(evaluateGovernedFreeze({ policyPath: "p.json", base, head, rows: [7, 8] })).toMatchObject({
			accepted: true,
			changed: ["src/x.js"],
		});
	});

	it("refuses a history rewrite, an entry that does not name the change, and a silent unprotection", () => {
		const rewritten = policyOf({ "src/x.js": b }, [
			{ version: 1, row: 8, paths: ["src/x.js"], reason: "rewritten" },
			{ version: 2, row: 8, paths: ["src/x.js"], reason: "r" },
		]);
		const rewrite = evaluateGovernedFreeze({
			policyPath: "p.json",
			base,
			head: { policy: rewritten, policySha256: "2".repeat(64), digests: { "src/x.js": b } },
			rows: [7, 8],
		});
		expect(rewrite.errors.join("\n")).toMatch(/append-only/u);
		const unnamed = policyOf({ "src/x.js": b, "src/y.js": a }, [
			...v1.history,
			{ version: 2, row: 8, paths: ["src/y.js"], reason: "r" },
		]);
		const notNamed = evaluateGovernedFreeze({
			policyPath: "p.json",
			base,
			head: { policy: unnamed, policySha256: "2".repeat(64), digests: { "src/x.js": b, "src/y.js": a } },
			rows: [7, 8],
		});
		expect(notNamed.errors.join("\n")).toMatch(/not named by a new history entry: src\/x\.js/u);
		const dropped = policyOf({ "src/y.js": a }, [
			...v1.history,
			{ version: 2, row: 8, paths: ["src/y.js"], reason: "r" },
		]);
		const unprotected = evaluateGovernedFreeze({
			policyPath: "p.json",
			base,
			head: { policy: dropped, policySha256: "2".repeat(64), digests: { "src/x.js": a, "src/y.js": a } },
			rows: [7, 8],
		});
		expect(unprotected.errors.join("\n")).toMatch(/not named by a new history entry: src\/x\.js/u);
	});

	it("refuses a protected change while the policy bytes stay the same, even when the base was already stale", () => {
		const stale = evaluateGovernedFreeze({
			policyPath: "p.json",
			base: { ...base, digests: { "src/x.js": b } },
			head: { ...base, digests: { "src/x.js": "c".repeat(64) } },
			rows: [7],
		});
		expect(stale.accepted).toBe(false);
		expect(stale.errors.join("\n")).toMatch(/changed without a policy change/u);
	});
});

describe("governed freeze gate on a controlled repository", () => {
	let root = "";
	let base = "";
	let preGate = "";
	const policyPath = "governance/policy.json";

	function commitAll(message: string): string {
		git(root, "add", "-A");
		git(root, "commit", "-q", "--allow-empty", "-m", message);
		return git(root, "rev-parse", "HEAD");
	}

	function writePolicy(policy: GovernedPolicy): void {
		mkdirSync(join(root, "governance"), { recursive: true });
		writeJson(root, policyPath, { ...policy, decisionLog: "docs/log.md" });
	}

	function evaluate(): { accepted: boolean; errors: string[] } {
		return evaluateRepositoryGovernedFreeze({ repositoryRoot: root, policyPath, base }) as {
			accepted: boolean;
			errors: string[];
		};
	}

	beforeAll(() => {
		root = mkdtempSync(join(tmpdir(), "ts-drp-governed-freeze-"));
		git(root, "init", "-q", "-b", "main");
		git(root, "config", "gc.auto", "0");
		git(root, "config", "gc.autoDetach", "false");
		mkdirSync(join(root, "docs"));
		mkdirSync(join(root, "src"));
		writeFileSync(
			join(root, "docs/log.md"),
			"| # | Decision | By | Why | Result |\n|---|---|---|---|---|\n| 1 | adopt | o | w | r |\n"
		);
		writeFileSync(join(root, "src/x.js"), "export const x = 1;\n");
		preGate = commitAll("before the gate");
		writePolicy(
			policyOf({ "src/x.js": sha256("export const x = 1;\n") }, [
				{ version: 1, row: 1, paths: ["src/x.js"], reason: "adopt" },
			])
		);
		base = commitAll("base");
	});

	afterAll(() => {
		if (root !== "") rmSync(root, TEMP_CLEANUP_RM_OPTIONS);
	});

	function resetToBase(): void {
		git(root, "reset", "-q", "--hard", base);
	}

	it("bootstraps: a policy added with entries naming every protected file passes", () => {
		resetToBase();
		expect(evaluateRepositoryGovernedFreeze({ repositoryRoot: root, policyPath, base: preGate })).toMatchObject({
			accepted: true,
			changed: ["src/x.js"],
		});
		expect(evaluate().errors).toEqual([]);
	});

	it("FAILS an unpinned change to a protected file", () => {
		resetToBase();
		writeFileSync(join(root, "src/x.js"), "export const x = 2;\n");
		commitAll("unpinned change");
		const result = evaluate();
		expect(result.accepted).toBe(false);
		expect(result.errors.join("\n")).toMatch(/differs from its pin: src\/x\.js/u);
		expect(result.errors.join("\n")).toMatch(/changed without a policy change: src\/x\.js/u);
	});

	it("FAILS a pinned change whose history entry cites no decision row", () => {
		resetToBase();
		writeFileSync(join(root, "src/x.js"), "export const x = 2;\n");
		writePolicy(
			policyOf({ "src/x.js": sha256("export const x = 2;\n") }, [
				{ version: 1, row: 1, paths: ["src/x.js"], reason: "adopt" },
				{ version: 2, row: 2, paths: ["src/x.js"], reason: "x becomes 2" },
			])
		);
		commitAll("pinned, row 2 missing");
		expect(evaluate().errors.join("\n")).toMatch(/cites row 2, which is not a decision row of docs\/log\.md/u);
	});

	it("PASSES a pinned change whose history entry cites a decision row", () => {
		resetToBase();
		writeFileSync(join(root, "src/x.js"), "export const x = 2;\n");
		writeFileSync(
			join(root, "docs/log.md"),
			`${readFileSync(join(root, "docs/log.md"), "utf8")}| 2 | x becomes 2 | o | w | r |\n`
		);
		writePolicy(
			policyOf({ "src/x.js": sha256("export const x = 2;\n") }, [
				{ version: 1, row: 1, paths: ["src/x.js"], reason: "adopt" },
				{ version: 2, row: 2, paths: ["src/x.js"], reason: "x becomes 2" },
			])
		);
		commitAll("pinned with row 2");
		expect(evaluate()).toMatchObject({ accepted: true, errors: [] });
	});

	it("FAILS uncommitted protected changes and a protected path that becomes a symlink", () => {
		resetToBase();
		writeFileSync(join(root, "src/x.js"), "export const x = 3;\n");
		expect(evaluate().errors.join("\n")).toMatch(/uncommitted changes/u);
		resetToBase();
		rmSync(join(root, "src/x.js"));
		symlinkSync("../docs/log.md", join(root, "src/x.js"));
		commitAll("symlink");
		expect(evaluate().accepted).toBe(false);
		resetToBase();
	});
});

// The production gates, on a sparse shared clone of this repository at HEAD.
describe("production freeze jobs run from the head (decision row 187)", () => {
	// Synchronous subprocesses can occupy the worker for over a minute across cases.
	// Let Vitest receive pending task acknowledgements between them.
	afterEach(() => setImmediate());

	let clone = "";
	let base = "";
	let closure: string[] = [];

	function commit(message: string): void {
		git(clone, "commit", "-q", "-a", "-m", message);
	}

	function runChecker(checker: string, cwd = clone): { status: number | null; output: string } {
		const result = spawnSync(process.execPath, [checker, base], { cwd, encoding: "utf8" });
		return { status: result.status, output: `${result.stdout}${result.stderr}` };
	}

	// Re-pin a change the way a governed pull request does: every sha256 of a changed file is replaced across the
	// closure until nothing changes, then the governed policies pin the new bytes and append one history entry.
	function governChange(row: number): void {
		const baseDigest = (path: string): string | undefined => {
			try {
				return sha256(execFileSync("git", ["show", `${base}:${path}`], { cwd: clone }));
			} catch {
				return undefined;
			}
		};
		const pending = new Set(git(clone, "diff", "--name-only", base).split("\n").filter(Boolean));
		const published = new Map<string, string>();
		while (pending.size > 0) {
			const [path] = pending;
			pending.delete(path);
			const before = published.get(path) ?? baseDigest(path);
			const after = sha256(readFileSync(join(clone, path)));
			if (before === undefined || before === after) continue;
			published.set(path, after);
			for (const target of closure) {
				if (target === path) continue;
				const text = readFileSync(join(clone, target), "utf8");
				if (text.includes(before)) {
					writeFileSync(join(clone, target), text.replaceAll(before, after));
					pending.add(target);
				}
			}
		}
		for (const policyPath of [ARTIFACT_POLICY, NUMERIC_POLICY]) {
			const policy = readJson<GovernedPolicy>(clone, policyPath);
			const changed = Object.keys(policy.protected).filter(
				(path) => sha256(readFileSync(join(clone, path))) !== policy.protected[path]
			);
			if (changed.length === 0) continue;
			for (const path of changed) policy.protected[path] = sha256(readFileSync(join(clone, path)));
			policy.version += 1;
			policy.history.push({ version: policy.version, row, paths: changed.sort(), reason: "governed test change" });
			writeJson(clone, policyPath, policy);
		}
	}

	beforeAll(() => {
		const artifact = readJson<GovernedPolicy>(ROOT, ARTIFACT_POLICY);
		const numeric = readJson<GovernedPolicy>(ROOT, NUMERIC_POLICY);
		const tuple = readJson<{ protectedPaths: string[] }>(
			ROOT,
			"packages/protocol-v3/conformance/freeze-policy-v3.json"
		);
		closure = [
			...new Set([
				...Object.keys(artifact.protected),
				...Object.keys(numeric.protected),
				"tests/fixtures/phase-4a-numeric-freeze-successor/successor-contract.json",
			]),
		].sort();
		const paths = [
			...closure,
			...tuple.protectedPaths,
			"packages/protocol-v3/conformance/freeze-policy-v3.json",
			ARTIFACT_POLICY,
			NUMERIC_POLICY,
			DECISION_LOG,
		];
		const parent = mkdtempSync(join(tmpdir(), "ts-drp-governed-freeze-production-"));
		clone = join(parent, "repo");
		execFileSync(
			"git",
			["-c", "gc.auto=0", "-c", "gc.autoDetach=false", "clone", "-q", "--shared", "--no-checkout", ROOT, clone],
			{ stdio: "ignore" }
		);
		git(clone, "config", "gc.auto", "0");
		git(clone, "config", "gc.autoDetach", "false");
		git(clone, "config", "core.sparseCheckout", "true");
		const gitDirectory = resolve(clone, git(clone, "rev-parse", "--git-dir"));
		mkdirSync(join(gitDirectory, "info"), { recursive: true });
		writeFileSync(join(gitDirectory, "info/sparse-checkout"), `${paths.map((path) => `/${path}`).join("\n")}\n`);
		git(clone, "checkout", "-q", "--detach", git(ROOT, "rev-parse", "HEAD"));
		base = git(clone, "rev-parse", "HEAD");
	}, 120_000);

	afterAll(() => {
		if (clone !== "") rmSync(dirname(clone), TEMP_CLEANUP_RM_OPTIONS);
	});

	function resetToBase(): void {
		git(clone, "reset", "-q", "--hard", base);
	}

	it("both jobs pass on the head as committed", () => {
		resetToBase();
		for (const checker of [ARTIFACT_CHECKER, NUMERIC_CHECKER]) {
			const result = runChecker(checker);
			expect(result.status, result.output).toBe(0);
		}
	});

	it("a copy of the numeric successor checker run from outside the repository loads and passes", () => {
		resetToBase();
		const copy = join(mkdtempSync(join(tmpdir(), "ts-drp-numeric-checker-copy-")), "check.mjs");
		try {
			copyFileSync(join(clone, NUMERIC_CHECKER), copy);
			const result = runChecker(copy);
			expect(result.output).not.toMatch(/ENOENT|at file:/u);
			expect(result.status, result.output).toBe(0);
		} finally {
			rmSync(dirname(copy), TEMP_CLEANUP_RM_OPTIONS);
		}
	});

	it("FAILS an unpinned change to a file only the governed policy pins (numeric successor spec)", () => {
		resetToBase();
		const spec = "packages/protocol-v3/conformance/blueprint-numeric-determinism-successor-v2/spec.md";
		writeFileSync(join(clone, spec), `${readFileSync(join(clone, spec), "utf8")}\nUngoverned sentence.\n`);
		commit("unpinned successor spec change");
		const result = runChecker(NUMERIC_CHECKER);
		expect(result.status).toBe(1);
		expect(result.output).toMatch(/governed freeze violation/u);
		expect(result.output).toContain(`protected file differs from its pin: ${spec}`);
	});

	it("FAILS the same change pinned but citing a row the decision log does not hold", () => {
		resetToBase();
		const spec = "packages/protocol-v3/conformance/blueprint-numeric-determinism-successor-v2/spec.md";
		writeFileSync(join(clone, spec), `${readFileSync(join(clone, spec), "utf8")}\nGoverned sentence.\n`);
		governChange(999_999);
		commit("pinned successor spec change, missing row");
		const result = runChecker(NUMERIC_CHECKER);
		expect(result.status).toBe(1);
		expect(result.output).toMatch(/cites row 999999, which is not a decision row/u);
	});

	it("PASSES the same change pinned with a decision row", () => {
		resetToBase();
		const spec = "packages/protocol-v3/conformance/blueprint-numeric-determinism-successor-v2/spec.md";
		writeFileSync(join(clone, spec), `${readFileSync(join(clone, spec), "utf8")}\nGoverned sentence.\n`);
		governChange(GOVERNING_ROW);
		commit("pinned successor spec change with a row");
		const result = runChecker(NUMERIC_CHECKER);
		expect(result.status, result.output).toBe(0);
	});

	it("a toolchain change (like row 183's) FAILS unpinned and PASSES pinned with a row, on both jobs", () => {
		resetToBase();
		const toolchain = "packages/blueprint-toolchain/src/index.js";
		writeFileSync(join(clone, toolchain), `${readFileSync(join(clone, toolchain), "utf8")}// governed change\n`);
		commit("unpinned toolchain change");
		expect(runChecker(NUMERIC_CHECKER).status).toBe(1);
		resetToBase();
		writeFileSync(join(clone, toolchain), `${readFileSync(join(clone, toolchain), "utf8")}// governed change\n`);
		governChange(GOVERNING_ROW);
		commit("pinned toolchain change with a row");
		for (const checker of [ARTIFACT_CHECKER, NUMERIC_CHECKER]) {
			const result = runChecker(checker);
			expect(result.status, result.output).toBe(0);
		}
	});

	it("an artifact profile addendum change FAILS unpinned and PASSES pinned with a row", () => {
		resetToBase();
		const addendum = "docs/protocol/blueprint-artifact-profile-v3.md";
		writeFileSync(join(clone, addendum), `${readFileSync(join(clone, addendum), "utf8")}\nA governed note.\n`);
		commit("unpinned addendum change");
		expect(runChecker(ARTIFACT_CHECKER).status).toBe(1);
		resetToBase();
		writeFileSync(join(clone, addendum), `${readFileSync(join(clone, addendum), "utf8")}\nA governed note.\n`);
		governChange(GOVERNING_ROW);
		commit("pinned addendum change with a row");
		for (const checker of [ARTIFACT_CHECKER, NUMERIC_CHECKER]) {
			const result = runChecker(checker);
			expect(result.status, result.output).toBe(0);
		}
	});
});
