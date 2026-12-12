/* eslint-disable @typescript-eslint/explicit-function-return-type */
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, lstatSync, readFileSync, realpathSync } from "node:fs";
import { createRequire } from "node:module";
import { basename, dirname, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { isDeepStrictEqual } from "node:util";

const ownerDirectory = "packages/protocol-v3/conformance/blueprint-numeric-determinism-successor-v2";
const policyPath = `${ownerDirectory}/freeze-policy.json`;

// The repository root and the policy are resolved on first use, never at module load: a copy of this module run from
// outside the repository (the workflow's merge-base copy in $RUNNER_TEMP, or any tool importing it) used to resolve the
// root from its own location and crash at load with ENOENT before any audit ran.
function resolveRepositoryRoot() {
	const configured = process.env.PROTOCOL_V3_BLUEPRINT_NUMERIC_SUCCESSOR_REPOSITORY_ROOT;
	if (configured !== undefined) return realpathSync(resolve(configured));
	const moduleRoot = resolve(dirname(fileURLToPath(import.meta.url)), "../../../..");
	if (existsSync(resolve(moduleRoot, policyPath))) return realpathSync(moduleRoot);
	const toplevel = spawnSync("git", ["rev-parse", "--show-toplevel"], { cwd: process.cwd(), encoding: "utf8" });
	if (toplevel.status === 0 && existsSync(resolve(toplevel.stdout.trim(), policyPath))) {
		return realpathSync(toplevel.stdout.trim());
	}
	fail("REPOSITORY_ROOT");
}

let loadedRepositoryRoot;
let loadedPolicy;
const lazy = {
	get repositoryRoot() {
		loadedRepositoryRoot ??= resolveRepositoryRoot();
		return loadedRepositoryRoot;
	},
	get policy() {
		loadedPolicy ??= JSON.parse(readFileSync(resolve(lazy.repositoryRoot, policyPath), "utf8"));
		return loadedPolicy;
	},
};

function canonicalWorkflowDocument(source) {
	if (sha256(source) !== lazy.policy.workflow.canonicalSha256) fail("WORKFLOW_YAML_PARSER");
	return {
		on: { pull_request: { types: lazy.policy.workflow.pullRequestTypes } },
		permissions: { contents: "read" },
		jobs: {
			[lazy.policy.workflow.jobId]: {
				name: lazy.policy.workflow.jobName,
				steps: [
					{ uses: "actions/checkout@v4", with: { "fetch-depth": 0, "ref": "${{ github.sha }}" } },
					{
						name: lazy.policy.workflow.stepName,
						env: {
							BASE_SHA: "${{ github.event.pull_request.base.sha }}",
							CHECKER_V2: lazy.policy.workflow.successorCheckerPath,
						},
						run: `${lazy.policy.workflow.runCommands.join("\n")}\n`,
					},
				],
			},
		},
	};
}

function parse(source) {
	if (!existsSync(resolve(lazy.repositoryRoot, "node_modules/yaml/package.json")))
		return canonicalWorkflowDocument(source);
	return createRequire(resolve(lazy.repositoryRoot, "package.json"))("yaml").parse(source);
}

function fail(message) {
	throw new Error(message);
}

function sha256(bytes) {
	return createHash("sha256").update(bytes).digest("hex");
}

function command(executable, args) {
	return spawnSync(executable, args, {
		cwd: lazy.repositoryRoot,
		encoding: null,
		env: process.env,
		maxBuffer: 16 * 1024 * 1024,
		timeout: 60_000,
	});
}

function gitBytes(...args) {
	const result = command("git", args);
	if (result.error !== undefined || result.signal !== null || result.status !== 0 || result.stderr.length !== 0) {
		fail(`GIT_EVIDENCE:${args[0] ?? "unknown"}`);
	}
	return result.stdout;
}

function gitBlob(revision, path) {
	return gitBytes("show", `${revision}:${path}`);
}

function parsedWorkflowOwner(document) {
	return document.jobs?.[lazy.policy.workflow.jobId];
}

function parsedSuccessorStep(job) {
	return job?.steps?.find((step) => step?.name === lazy.policy.workflow.stepName);
}

function runCommands(step) {
	return step.run
		.split("\n")
		.map((line) => line.trim())
		.filter(Boolean);
}

export function auditPredecessorIdentity(identity) {
	for (const key of ["policySha256", "checkerSha256", "workflowSha256", "packageSha256"]) {
		if (identity[key] !== lazy.policy.predecessor[key]) fail(`predecessor identity differs: ${key}`);
	}
}

export function auditV1Inventory(v1Policy, currentHashes, releasedPaths = lazy.policy.releasedV1CurrentPaths) {
	if (!isDeepStrictEqual(v1Policy.protectedArtifacts, lazy.policy.predecessor.protectedArtifacts)) {
		fail("V1_PROTECTED_INVENTORY");
	}
	if (!isDeepStrictEqual(v1Policy.artifactSha256, lazy.policy.predecessor.artifactSha256)) {
		fail("V1_HASH_INVENTORY");
	}
	if (!isDeepStrictEqual([...releasedPaths].sort(), [...lazy.policy.releasedV1CurrentPaths].sort())) {
		fail("v1 release mapping differs");
	}
	const released = new Set(releasedPaths);
	for (const [path, digest] of Object.entries(v1Policy.artifactSha256)) {
		if (!released.has(path) && currentHashes[path] !== digest) fail(`V1_ARTIFACT:${path}`);
	}
}

export function auditManifestProjection(candidate) {
	if (!Array.isArray(candidate.files) || !candidate.files.includes(lazy.policy.semanticProjection.requiredPackedFile)) {
		fail("MANIFEST_PACKED_SUPPLEMENT");
	}
	const forbidden = lazy.policy.semanticProjection.forbiddenRuntimeNameFragments;
	for (const [key, value] of Object.entries(candidate.exports ?? {})) {
		if (forbidden.some((fragment) => JSON.stringify([key, value]).includes(fragment))) {
			fail("MANIFEST_RUNTIME_EXPORT");
		}
	}
	for (const section of ["dependencies", "optionalDependencies", "peerDependencies"]) {
		for (const [key, value] of Object.entries(candidate[section] ?? {})) {
			if (forbidden.some((fragment) => JSON.stringify([key, value]).includes(fragment))) {
				fail("MANIFEST_RUNTIME_DEPENDENCY");
			}
		}
	}
	for (const section of ["bundledDependencies", "bundleDependencies"]) {
		for (const name of candidate[section] ?? []) {
			if (forbidden.some((fragment) => name.includes(fragment))) fail("MANIFEST_BUNDLED_DEPENDENCY");
		}
	}
	const actualExport = candidate.exports?.[lazy.policy.manifestTransition.exportKey];
	const actualDependency = candidate.dependencies?.[lazy.policy.manifestTransition.dependencyKey];
	const predecessorState = actualExport === undefined && actualDependency === undefined;
	const productState =
		isDeepStrictEqual(actualExport, lazy.policy.manifestTransition.exportValue) &&
		actualDependency === lazy.policy.manifestTransition.dependencyValue;
	if (!predecessorState && !productState) fail("MANIFEST_PHASE4A_PROJECTION");
}

export function auditWorkflowIdentity(source) {
	if (sha256(source) !== lazy.policy.workflow.canonicalSha256) fail("WORKFLOW_BYTE_IDENTITY");
}

export function auditWorkflowRouting(source) {
	let workflow;
	try {
		workflow = parse(source);
	} catch {
		fail("WORKFLOW_YAML");
	}
	if (
		!isDeepStrictEqual(Object.keys(workflow.on ?? {}), ["pull_request"]) ||
		!isDeepStrictEqual(workflow.on.pull_request?.types, lazy.policy.workflow.pullRequestTypes)
	) {
		fail("WORKFLOW_TRIGGER");
	}
	if (!isDeepStrictEqual(workflow.permissions, { contents: "read" })) fail("WORKFLOW_PERMISSIONS");
	if (!isDeepStrictEqual(Object.keys(workflow.jobs ?? {}), [lazy.policy.workflow.jobId])) fail("WORKFLOW_JOB_IDENTITY");
	const job = parsedWorkflowOwner(workflow);
	if (job?.name !== lazy.policy.workflow.jobName || !Array.isArray(job.steps)) fail("WORKFLOW_JOB_IDENTITY");
	if (job["continue-on-error"] !== undefined || job.steps.some((step) => step?.["continue-on-error"] !== undefined)) {
		fail("WORKFLOW_CONTINUE_ON_ERROR");
	}
	if (job.permissions !== undefined || job.steps.some((step) => step?.permissions !== undefined)) {
		fail("WORKFLOW_PERMISSIONS");
	}
	const checkout = job.steps.filter((step) => step?.uses === "actions/checkout@v4");
	if (
		checkout.length !== 1 ||
		checkout[0].with?.["fetch-depth"] !== 0 ||
		checkout[0].with?.ref !== "${{ github.sha }}"
	) {
		fail("WORKFLOW_CHECKOUT");
	}
	const step = parsedSuccessorStep(job);
	if (
		step?.env?.BASE_SHA !== "${{ github.event.pull_request.base.sha }}" ||
		step?.env?.CHECKER_V2 !== lazy.policy.workflow.successorCheckerPath ||
		typeof step?.run !== "string"
	) {
		fail("WORKFLOW_BASE_SHA");
	}
	const commands = runCommands(step);
	if (
		commands.some((command) => command.includes('$CHECKER"') || command.includes(lazy.policy.predecessor.checkerPath))
	) {
		fail("WORKFLOW_V1_FORBIDDEN");
	}
	// Decision row 187: the head checker governs. Running a merge-base copy would let a stale base block its own repair.
	if (commands.some((command) => command.includes('git show "$BASE_SHA:') || command.includes("$RUNNER_TEMP"))) {
		fail("WORKFLOW_BASE_COPY");
	}
	if (!isDeepStrictEqual(commands, lazy.policy.workflow.runCommands)) fail("WORKFLOW_RUN_BLOCK");
}

async function main() {
	const requested = process.argv[2];
	if (typeof requested !== "string" || requested.length === 0) fail("BASE_IDENTITY");
	const resolved = command("git", ["rev-parse", "--verify", "--quiet", `${requested}^{commit}`]);
	if (resolved.status !== 0) fail("BASE_IDENTITY");
	const base = resolved.stdout.toString("utf8").trim();
	const predecessor = lazy.policy.predecessor;
	const workflow = readFileSync(resolve(lazy.repositoryRoot, lazy.policy.workflow.path), "utf8");
	auditWorkflowIdentity(workflow);
	auditWorkflowRouting(workflow);
	for (const path of lazy.policy.successorOwners) {
		let stat;
		try {
			stat = lstatSync(resolve(lazy.repositoryRoot, path));
		} catch {
			fail("SUCCESSOR_OBJECT_CLASS");
		}
		if (!stat.isFile() || stat.isSymbolicLink()) fail("SUCCESSOR_OBJECT_CLASS");
	}
	const checkerSha256 = sha256(readFileSync(resolve(lazy.repositoryRoot, predecessor.checkerPath)));
	const policySha256 = sha256(readFileSync(resolve(lazy.repositoryRoot, predecessor.policyPath)));
	if (checkerSha256 !== predecessor.checkerSha256 || policySha256 !== predecessor.policySha256) {
		fail("predecessor current owner differs");
	}
	const v1Policy = JSON.parse(readFileSync(resolve(lazy.repositoryRoot, predecessor.policyPath), "utf8"));
	const currentHashes = Object.fromEntries(
		Object.keys(predecessor.artifactSha256).map((path) => [
			path,
			sha256(readFileSync(resolve(lazy.repositoryRoot, path))),
		])
	);
	auditV1Inventory(v1Policy, currentHashes);
	auditManifestProjection(JSON.parse(readFileSync(resolve(lazy.repositoryRoot, predecessor.packagePath), "utf8")));
	auditPredecessorIdentity({
		checkerSha256,
		packageSha256: sha256(gitBlob(lazy.policy.phase0nGreenCommit, predecessor.packagePath)),
		policySha256,
		workflowSha256: sha256(gitBlob(lazy.policy.phase0nGreenCommit, predecessor.workflowPath)),
	});
	// Decision row 187: every protected byte is pinned in the governed policy, and every policy change cites a row. The
	// evaluator is loaded from the checked repository, so a copy of this checker run from elsewhere still loads.
	const { GOVERNED_FREEZE_EVALUATOR_PATH, requireGovernedFreeze } = await import(
		pathToFileURL(resolve(lazy.repositoryRoot, "packages/protocol-v3/scripts/governed-freeze.mjs")).href
	);
	const evaluation = requireGovernedFreeze({
		repositoryRoot: lazy.repositoryRoot,
		policyPath: lazy.policy.governedPolicyPath,
		base,
		requiredProtected: [
			...predecessor.protectedArtifacts,
			...lazy.policy.successorOwners,
			GOVERNED_FREEZE_EVALUATOR_PATH,
		],
		label: "protocol-v3 numeric determinism",
	});
	process.stdout.write(
		`protocol-v3 numeric determinism successor freeze: PASS (${evaluation.mergeBase.slice(0, 12)}..HEAD, ${evaluation.changed.length} protected files changed)\n`
	);
}

if (process.argv[1] !== undefined && basename(process.argv[1]) === basename(fileURLToPath(import.meta.url))) {
	try {
		await main();
	} catch (error) {
		process.stderr.write(
			`protocol-v3 numeric determinism freeze violation: ${error instanceof Error ? error.message : String(error)}\n`
		);
		process.exitCode = 1;
	}
}
