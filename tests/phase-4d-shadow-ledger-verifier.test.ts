// eslint-disable-next-line import/no-unresolved -- Private subpath aliased by Vite and built in packages/test-utils.
import { appendShadowLedger, deriveShadowSeed as runnerDeriveSeed } from "@ts-drp/test-utils/shadow-runner";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { parse } from "yaml";

import {
	deriveShadowSeed,
	PHASE6_EXIT_MIN_DAYS,
	PHASE6_EXIT_MIN_EPOCHS,
	SHADOW_NIGHTLY_EPOCHS,
	SHADOW_NIGHTLY_REFERENCE_SAMPLES,
	SHADOW_NIGHTLY_SHARDS,
	SHADOW_RUN_SCHEMA_VERSION,
	SHADOW_VERTICES_PER_EPOCH,
	validateNightlyReport,
	validateShadowSoakLedger,
	verifyLedgerCandidate,
} from "../scripts/production-hardening/verify-shadow-soak-ledger.mjs";

const REPOSITORY_ROOT = resolve(import.meta.dirname, "..");
const VERIFIER_SCRIPT = resolve(REPOSITORY_ROOT, "scripts/production-hardening/verify-shadow-soak-ledger.mjs");
const REPO_LEDGER_PATH = resolve(REPOSITORY_ROOT, "docs/production-hardening/shadow-soak-ledger.json");
const temporaryRoots: string[] = [];

afterEach(() => {
	while (temporaryRoots.length > 0) {
		const root = temporaryRoots.pop();
		if (root !== undefined) rmSync(root, { force: true, recursive: true });
	}
});

interface NightlyReport {
	appliedVertices: number;
	browsers: string[];
	completedEpochs: number;
	completedShards: number;
	date: string;
	epochs: number;
	mismatches: Array<Record<string, unknown>>;
	nonemptyStates: number;
	referenceSamples: number;
	runtimes: string[];
	schemaVersion: 1;
	seed: number;
	sha: string;
	shards: number;
	tier: "nightly" | "pr";
}

function utcDateForOffset(dayOffset: number): string {
	const base = Date.UTC(2026, 11, 1);
	return new Date(base + dayOffset * 86_400_000).toISOString().slice(0, 10);
}

function makeNightlyReport(dayOffset: number, overrides: Partial<NightlyReport> = {}): NightlyReport {
	const date = overrides.date ?? utcDateForOffset(dayOffset);
	const sha = overrides.sha ?? `${dayOffset.toString(16).padStart(8, "0")}${"a".repeat(32)}`;
	const seed = overrides.seed ?? deriveShadowSeed({ date, sha });
	return {
		appliedVertices: SHADOW_NIGHTLY_EPOCHS * SHADOW_VERTICES_PER_EPOCH,
		browsers: [],
		completedEpochs: SHADOW_NIGHTLY_EPOCHS,
		completedShards: SHADOW_NIGHTLY_SHARDS,
		date,
		epochs: SHADOW_NIGHTLY_EPOCHS,
		mismatches: [],
		nonemptyStates: SHADOW_NIGHTLY_EPOCHS,
		referenceSamples: SHADOW_NIGHTLY_REFERENCE_SAMPLES,
		runtimes: ["node-22"],
		schemaVersion: SHADOW_RUN_SCHEMA_VERSION,
		seed,
		sha,
		shards: SHADOW_NIGHTLY_SHARDS,
		tier: "nightly",
		...overrides,
	};
}

function createTempDir(): string {
	const dir = mkdtempSync(join(tmpdir(), "shadow-ledger-verifier-"));
	temporaryRoots.push(dir);
	return dir;
}

describe("Phase 4d shadow soak ledger verifier and daily PR accumulation workflow", () => {
	it("agrees with @ts-drp/test-utils/shadow-runner seed derivation and appendShadowLedger", () => {
		const day0 = makeNightlyReport(0);
		expect(day0.seed).toBe(runnerDeriveSeed({ date: day0.date, sha: day0.sha }));
		const appended = appendShadowLedger({ candidate: day0, ledger: [] });
		const verified = verifyLedgerCandidate({ baseLedger: [], proposedLedger: [...appended], report: day0 });
		expect(verified).toMatchObject({
			action: "accept",
			reportDate: day0.date,
			reportSeed: day0.seed,
			reportSha: day0.sha,
			summary: {
				distinctDays: 1,
				exitBar: {
					daysRemaining: PHASE6_EXIT_MIN_DAYS - 1,
					epochsRemaining: PHASE6_EXIT_MIN_EPOCHS - SHADOW_NIGHTLY_EPOCHS,
					met: false,
					minDays: PHASE6_EXIT_MIN_DAYS,
					minEpochs: PHASE6_EXIT_MIN_EPOCHS,
				},
				totalEpochs: SHADOW_NIGHTLY_EPOCHS,
				totalMismatches: 0,
				valid: true,
			},
		});
	});

	it("reports exact exit bar distance for an empty ledger", () => {
		const empty = join(createTempDir(), "empty.json");
		writeFileSync(empty, "[]");
		const result = spawnSync(process.execPath, [VERIFIER_SCRIPT, "verify-ledger", empty, "--json"], {
			encoding: "utf8",
		});
		expect(result.status, result.stderr).toBe(0);
		const summary = JSON.parse(result.stdout) as {
			distinctDays: number;
			exitBar: { daysRemaining: number; epochsRemaining: number; met: boolean };
			totalEpochs: number;
			valid: boolean;
		};
		expect(summary).toMatchObject({
			distinctDays: 0,
			exitBar: {
				daysRemaining: 30,
				epochsRemaining: 100_000,
				met: false,
			},
			totalEpochs: 0,
			valid: true,
		});
	});

	it("verifies the committed ledger including the first eight nightly reports", () => {
		const rows = JSON.parse(readFileSync(REPO_LEDGER_PATH, "utf8")) as { date: string }[];
		expect(rows.slice(0, 8).map((row) => row.date)).toEqual(
			Array.from({ length: 8 }, (_, index) => `2026-12-${14 + index}`)
		);
		const result = spawnSync(process.execPath, [VERIFIER_SCRIPT, "verify-ledger", REPO_LEDGER_PATH, "--json"], {
			encoding: "utf8",
		});
		expect(result.status, result.stderr).toBe(0);
		const epochs = rows.length * SHADOW_NIGHTLY_EPOCHS;
		expect(JSON.parse(result.stdout)).toMatchObject({
			distinctDays: rows.length,
			exitBar: {
				daysRemaining: Math.max(0, 30 - rows.length),
				epochsRemaining: Math.max(0, 100_000 - epochs),
				met: rows.length >= 30 && epochs >= 100_000,
			},
			totalEpochs: epochs,
			valid: true,
		});
	});

	it("enforces the exact 30-day and 100,000-epoch Phase 6 exit bar boundary", () => {
		const dir = createTempDir();
		const twentyNineDays = Array.from({ length: 29 }, (_, index) => makeNightlyReport(index));
		const thirtyDays = Array.from({ length: 30 }, (_, index) => makeNightlyReport(index));

		const summary29 = validateShadowSoakLedger(twentyNineDays);
		expect(summary29.distinctDays).toBe(29);
		expect(summary29.totalEpochs).toBe(290_000);
		expect(summary29.exitBar).toEqual({
			daysRemaining: 1,
			epochsRemaining: 0,
			met: false,
			minDays: 30,
			minEpochs: 100_000,
		});

		const summary30 = validateShadowSoakLedger(thirtyDays);
		expect(summary30.distinctDays).toBe(30);
		expect(summary30.totalEpochs).toBe(300_000);
		expect(summary30.exitBar).toEqual({
			daysRemaining: 0,
			epochsRemaining: 0,
			met: true,
			minDays: 30,
			minEpochs: 100_000,
		});

		const path29 = join(dir, "ledger-29.json");
		const path30 = join(dir, "ledger-30.json");
		writeFileSync(path29, `${JSON.stringify(twentyNineDays, null, 2)}\n`);
		writeFileSync(path30, `${JSON.stringify(thirtyDays, null, 2)}\n`);

		const cli29 = spawnSync(process.execPath, [VERIFIER_SCRIPT, "verify-ledger", path29, "--require-exit-bar"], {
			encoding: "utf8",
		});
		expect(cli29.status).toBe(1);
		expect(cli29.stderr).toContain("1 days remaining");

		const cli30 = spawnSync(process.execPath, [VERIFIER_SCRIPT, "verify-ledger", path30, "--require-exit-bar"], {
			encoding: "utf8",
		});
		expect(cli30.status, cli30.stderr).toBe(0);
		expect(cli30.stdout).toContain("exitBarMet=true");
	});

	it("fails closed on mismatches, incomplete epochs, non-monotonic dates, tampered history, or bad seeds", () => {
		const day0 = makeNightlyReport(0);
		const day1 = makeNightlyReport(1);

		expect(() =>
			validateNightlyReport(
				makeNightlyReport(0, { mismatches: [{ epoch: 1, kind: "state-mismatch", seed: day0.seed }] })
			)
		).toThrow(/zero mismatches/u);
		expect(() => validateNightlyReport(makeNightlyReport(0, { completedEpochs: 9_999 }))).toThrow(/counts|completion/u);
		expect(() => validateNightlyReport(makeNightlyReport(0, { seed: day0.seed ^ 1 }))).toThrow(/seed/u);
		expect(() => validateNightlyReport({ ...day0, unexpected: true })).toThrow(/keys/u);
		expect(() => validateNightlyReport(makeNightlyReport(0, { runtimes: ["node-22", "node-22"] }))).toThrow(
			/sorted and duplicate-free/u
		);

		expect(() => validateShadowSoakLedger([day1, day0])).toThrow(/strictly increase/u);
		expect(() => validateShadowSoakLedger([day0, day0])).toThrow(/strictly increase/u);

		// Tampered history row must fail closed.
		const tamperedBase = [makeNightlyReport(0, { sha: "b".repeat(40) }), day1];
		expect(() => verifyLedgerCandidate({ baseLedger: [day0], proposedLedger: tamperedBase, report: day1 })).toThrow(
			/modified existing row 0/u
		);

		// Non-nightly report skips cleanly only when caller opts in.
		const dir = createTempDir();
		const basePath = join(dir, "base.json");
		const prReportPath = join(dir, "pr-report.json");
		const proposedPath = join(dir, "proposed.json");
		writeFileSync(basePath, "[]\n");
		writeFileSync(prReportPath, `${JSON.stringify(makeNightlyReport(0, { tier: "pr" }), null, 2)}\n`);
		writeFileSync(proposedPath, "[]\n");

		const strictPr = spawnSync(
			process.execPath,
			[VERIFIER_SCRIPT, "verify-candidate", "--base", basePath, "--report", prReportPath, "--proposed", proposedPath],
			{ encoding: "utf8" }
		);
		expect(strictPr.status).toBe(1);

		const skipPr = spawnSync(
			process.execPath,
			[
				VERIFIER_SCRIPT,
				"verify-candidate",
				"--base",
				basePath,
				"--report",
				prReportPath,
				"--proposed",
				proposedPath,
				"--allow-non-nightly-skip",
				"--json",
			],
			{ encoding: "utf8" }
		);
		expect(skipPr.status, skipPr.stderr).toBe(0);
		expect(JSON.parse(skipPr.stdout)).toMatchObject({ action: "skip-non-nightly", tier: "pr" });
	});

	it("pins safe daily PR accumulation in phase-4d-shadow-ledger-pr.yml without weakening comparison workflow", () => {
		const comparisonRaw = readFileSync(
			resolve(REPOSITORY_ROOT, ".github/workflows/phase-4d-shadow-comparison.yml"),
			"utf8"
		);
		const comparison = parse(comparisonRaw) as { permissions?: Record<string, string> };
		expect(comparison.permissions).toEqual({ contents: "read" });

		const prWorkflowRaw = readFileSync(
			resolve(REPOSITORY_ROOT, ".github/workflows/phase-4d-shadow-ledger-pr.yml"),
			"utf8"
		);
		expect(prWorkflowRaw).not.toContain("continue-on-error");
		const prWorkflow = parse(prWorkflowRaw) as {
			jobs: {
				"open-ledger-pr": {
					"if": string;
					"steps": Array<{ name?: string; run?: string }>;
					"timeout-minutes": number;
				};
			};
			on: {
				workflow_dispatch?: unknown;
				workflow_run?: { types?: string[]; workflows?: string[] };
			};
			permissions: Record<string, string>;
		};

		expect(prWorkflow.permissions).toEqual({
			"actions": "read",
			"contents": "write",
			"pull-requests": "write",
		});
		expect(prWorkflow.on.workflow_run).toEqual({
			types: ["completed"],
			workflows: ["Phase 4d Shadow Comparison"],
		});
		expect(prWorkflow.jobs["open-ledger-pr"]["timeout-minutes"]).toBe(10);
		expect(prWorkflow.jobs["open-ledger-pr"].if).toContain("conclusion == 'success'");
		expect(prWorkflow.jobs["open-ledger-pr"].if).toContain("head_branch == github.event.repository.default_branch");

		const combinedSteps = prWorkflow.jobs["open-ledger-pr"].steps.map((step) => step.run ?? "").join("\n");
		expect(combinedSteps).toContain("verify-shadow-soak-ledger.mjs verify-candidate");
		expect(combinedSteps).toContain("verify-shadow-soak-ledger.mjs verify-ledger");
		expect(combinedSteps).toContain('branch="chore/shadow-soak-ledger"');
		expect(combinedSteps).not.toContain("chore/shadow-soak-ledger-");
		expect(combinedSteps).toContain("gh pr edit");
		expect(combinedSteps).toContain("gh pr create");
		// Never push directly to default branch.
		expect(combinedSteps).not.toMatch(/git push[^\n]*(?:refs\/heads\/main|origin main)/u);
	});
});
