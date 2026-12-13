// Decision rows 188-197: every freeze workflow's change control is the governed freeze gate of row 187, run by
// governed-freeze-job.mjs with a versioned policy per family. For each governed command exactly as a workflow runs it:
// the head as committed passes, an unpinned change to a protected file FAILS, the change pinned with a history entry
// citing a row the decision log does not hold FAILS, and the change pinned citing a decision row PASSES.
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { setImmediate } from "node:timers/promises";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { parse } from "yaml";

const ROOT = resolve(import.meta.dirname, "..");
const DECISION_LOG = "docs/realtime-latency/README.md";
const POLICY_DIRECTORY = "packages/protocol-v3/conformance/governed-freeze";
const RUNNER = "packages/protocol-v3/scripts/governed-freeze-job.mjs";
const EVALUATOR = "packages/protocol-v3/scripts/governed-freeze.mjs";
const BASE_EXPRESSION = /^\$\{\{\s*github\.event\.pull_request\.base\.sha(?:\s*\|\|\s*github\.event\.before)?\s*\}\}$/u;
const MISSING_ROW = 999_999;
const TEMP_CLEANUP_RM_OPTIONS = Object.freeze({
	force: true,
	maxRetries: 8,
	recursive: true,
	retryDelay: 50,
});

// The freeze workflows of rows 188-196 (row 187's artifact profile and numeric determinism jobs run their policies
// through their own checkers and are covered by tests/governed-freeze.test.ts).
const FREEZE_WORKFLOWS = [
	"compaction-epoch-byte-capacity.yml",
	"compaction-epoch-capacity.yml",
	"protocol-v2-registry.yml",
	"protocol-v3-author-authorization.yml",
	"protocol-v3-blueprint-operation-budget.yml",
	"protocol-v3-blueprint-work-budget.yml",
	"protocol-v3-ed25519-profile-v2.yml",
	"protocol-v3-ed25519-profile.yml",
	"protocol-v3-equivocation-acl-reputation.yml",
	"protocol-v3-equivocation-author-projection.yml",
	"protocol-v3-equivocation-digest-identity.yml",
	"protocol-v3-equivocation-evidence-projection.yml",
	"protocol-v3-equivocation-gossip-budget.yml",
	"protocol-v3-pacemaker-profile.yml",
	"protocol-v3-registry.yml",
	"protocol-v3-seal-digest-identity.yml",
] as const;

interface GovernedPolicy {
	schemaVersion: string;
	gate: string;
	decisionLog: string;
	version: number;
	protected: Record<string, string>;
	history: { version: number; row: number; paths: string[]; reason: string }[];
}

interface GovernedCommand {
	readonly workflow: string;
	readonly job: string;
	readonly step: string;
	readonly command: string;
	readonly env: Readonly<Record<string, string>>;
	readonly policyPath: string;
}

interface WorkflowStep {
	readonly name?: string;
	readonly run?: string;
	readonly env?: Record<string, string>;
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

/**
 * Every governed-freeze-job.mjs command of the freeze workflows, with its step environment.
 * @returns The commands in workflow order.
 */
function governedCommands(): GovernedCommand[] {
	const commands: GovernedCommand[] = [];
	for (const workflow of FREEZE_WORKFLOWS) {
		const path = `.github/workflows/${workflow}`;
		const document = parse(readFileSync(join(ROOT, path), "utf8")) as {
			jobs: Record<string, { steps?: WorkflowStep[] }>;
		};
		for (const [job, definition] of Object.entries(document.jobs)) {
			for (const step of definition.steps ?? []) {
				if (typeof step.run !== "string") continue;
				for (const line of step.run.replaceAll("\\\n", " ").split("\n")) {
					const command = line.trim().replace(/\s+/gu, " ");
					if (!command.startsWith(`node ${RUNNER} `)) continue;
					const env = Object.fromEntries(Object.entries(step.env ?? {}).map(([key, value]) => [key, String(value)]));
					const [, , first] = command.split(" ");
					const policyPath = (first as string).replace(/^"\$(\w+)"$/u, (_, name: string) => env[name] ?? "");
					commands.push({ workflow: path, job, step: step.name ?? "(unnamed)", command, env, policyPath });
				}
			}
		}
	}
	return commands;
}

const COMMANDS = governedCommands();

describe("governed freeze families (decision rows 188-197)", () => {
	// Synchronous subprocesses can occupy the worker for over a minute across cases.
	// Let Vitest receive pending task acknowledgements between them.
	afterEach(() => setImmediate());

	let clone = "";
	let base = "";

	function resetToBase(): void {
		git(clone, "reset", "-q", "--hard", base);
	}

	function commit(message: string): void {
		git(clone, "commit", "-q", "-a", "-m", message);
	}

	function run(command: GovernedCommand): { status: number | null; output: string } {
		const env: Record<string, string> = { ...process.env } as Record<string, string>;
		for (const [key, value] of Object.entries(command.env)) env[key] = BASE_EXPRESSION.test(value) ? base : value;
		env.BASE_SHA = base;
		const result = spawnSync("bash", ["-e", "-o", "pipefail", "-c", command.command], {
			cwd: clone,
			encoding: "utf8",
			env,
		});
		return { status: result.status, output: `${result.stdout}${result.stderr}` };
	}

	/**
	 * The protected file a test changes: one the command's policy protects that is not the evaluator or the runner
	 * (they execute), preferring the workflow that runs the command.
	 * @param command - The governed command under test.
	 * @returns The repository path of the protected file to change.
	 */
	function targetOf(command: GovernedCommand): string {
		const policy = readJson<GovernedPolicy>(clone, command.policyPath);
		const candidates = Object.keys(policy.protected).filter((path) => path !== RUNNER && path !== EVALUATOR);
		return candidates.includes(command.workflow) ? command.workflow : (candidates[0] as string);
	}

	function change(path: string): void {
		writeFileSync(join(clone, path), `${readFileSync(join(clone, path), "utf8")}\n`);
	}

	// Pin the change the way a governed pull request does: every governed policy protecting the file re-pins it and
	// appends one history entry naming it.
	function govern(path: string, row: (policy: GovernedPolicy) => number): void {
		for (const name of readdirSync(join(clone, POLICY_DIRECTORY))) {
			const policyPath = `${POLICY_DIRECTORY}/${name}`;
			const policy = readJson<GovernedPolicy>(clone, policyPath);
			if (!Object.hasOwn(policy.protected, path)) continue;
			policy.protected[path] = sha256(readFileSync(join(clone, path)));
			policy.version += 1;
			policy.history.push({ version: policy.version, row: row(policy), paths: [path], reason: "governed test change" });
			writeFileSync(join(clone, policyPath), `${JSON.stringify(policy, null, "\t")}\n`);
		}
	}

	beforeAll(() => {
		const policies = readdirSync(join(ROOT, POLICY_DIRECTORY)).map((name) => `${POLICY_DIRECTORY}/${name}`);
		const paths = new Set<string>([DECISION_LOG, ...policies]);
		for (const policyPath of policies)
			for (const path of Object.keys(readJson<GovernedPolicy>(ROOT, policyPath).protected)) paths.add(path);
		for (const workflow of FREEZE_WORKFLOWS) paths.add(`.github/workflows/${workflow}`);
		const parent = mkdtempSync(join(tmpdir(), "ts-drp-governed-freeze-families-"));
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
		writeFileSync(join(gitDirectory, "info/sparse-checkout"), `${[...paths].map((path) => `/${path}`).join("\n")}\n`);
		git(clone, "checkout", "-q", "--detach", git(ROOT, "rev-parse", "HEAD"));
		base = git(clone, "rev-parse", "HEAD");
	}, 120_000);

	afterAll(() => {
		if (clone !== "") rmSync(dirname(clone), TEMP_CLEANUP_RM_OPTIONS);
	});

	it("finds a governed command in every freeze workflow, and every governed policy is run by one", () => {
		for (const workflow of FREEZE_WORKFLOWS)
			expect(
				COMMANDS.some((command) => command.workflow === `.github/workflows/${workflow}`),
				workflow
			).toBe(true);
		const governed = new Set(COMMANDS.map((command) => command.policyPath));
		for (const name of readdirSync(join(ROOT, POLICY_DIRECTORY))) {
			const policyPath = `${POLICY_DIRECTORY}/${name}`;
			if (policyPath.endsWith("/blueprint-artifact-profile.json")) continue;
			if (policyPath.endsWith("/blueprint-numeric-determinism.json")) continue;
			expect(governed.has(policyPath), policyPath).toBe(true);
		}
	});

	describe.each(COMMANDS.map((command) => [`${command.workflow} :: ${command.policyPath}`, command] as const))(
		"%s",
		(_, command) => {
			it("passes on the head as committed", () => {
				resetToBase();
				const result = run(command);
				expect(result.status, result.output).toBe(0);
				expect(result.output).toContain(`governed freeze passed: ${command.policyPath}`);
			});

			it("FAILS an unpinned change to a protected file", () => {
				resetToBase();
				const target = targetOf(command);
				change(target);
				commit("unpinned protected change");
				const result = run(command);
				expect(result.status).toBe(1);
				expect(result.output).toMatch(/governed freeze violation/u);
				expect(result.output).toContain(`protected file differs from its pin: ${target}`);
			});

			it("FAILS the change pinned with a history entry citing a row the decision log does not hold", () => {
				resetToBase();
				const target = targetOf(command);
				change(target);
				govern(target, () => MISSING_ROW);
				commit("pinned protected change, missing row");
				const result = run(command);
				expect(result.status).toBe(1);
				expect(result.output).toMatch(new RegExp(`cites row ${MISSING_ROW}, which is not a decision row`, "u"));
			});

			it("PASSES the change pinned with a history entry citing a decision row", () => {
				resetToBase();
				const target = targetOf(command);
				change(target);
				govern(target, (policy) => (policy.history.at(-1) as { row: number }).row);
				commit("pinned protected change citing a decision row");
				const result = run(command);
				expect(result.status, result.output).toBe(0);
				expect(result.output).toContain(`governed freeze passed: ${command.policyPath}`);
			});
		}
	);
});
