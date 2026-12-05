/* eslint-disable @typescript-eslint/explicit-function-return-type */
// Independent oracle for the numeric determinism successor. Since decision row 187 the one-time bootstrap topology
// is retired (the governed freeze policy replaces it, tests/governed-freeze.test.ts); the v1 inventory, manifest
// projection, predecessor identity and workflow structure stay.
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { parse, stringify } from "yaml";

export function clone(value) {
	return structuredClone(value);
}

export function expectedProductManifest(predecessor, contract) {
	const result = clone(predecessor);
	result.exports[contract.manifestTransition.exportKey] = clone(contract.manifestTransition.exportValue);
	result.dependencies[contract.manifestTransition.dependencyKey] = contract.manifestTransition.dependencyValue;
	return result;
}

export function auditExactProductTransition(predecessor, candidate, contract) {
	if (!isDeepStrictEqual(candidate, expectedProductManifest(predecessor, contract))) {
		throw new Error("product manifest differs from the exact D.95 transition");
	}
}

export function auditSemanticProjection(candidate, contract) {
	if (!Array.isArray(candidate.files) || !candidate.files.includes(contract.semanticProjection.requiredPackedFile)) {
		throw new Error("numeric determinism supplement is not packed");
	}
	const forbidden = contract.semanticProjection.forbiddenRuntimeNameFragments;
	for (const [key, value] of Object.entries(candidate.exports ?? {})) {
		if (forbidden.some((fragment) => JSON.stringify([key, value]).includes(fragment))) {
			throw new Error("numeric determinism runtime export is forbidden");
		}
	}
	for (const section of ["dependencies", "optionalDependencies", "peerDependencies"]) {
		for (const [key, value] of Object.entries(candidate[section] ?? {})) {
			if (forbidden.some((fragment) => JSON.stringify([key, value]).includes(fragment))) {
				throw new Error("deterministic math runtime dependency is forbidden");
			}
		}
	}
	for (const section of ["bundledDependencies", "bundleDependencies"]) {
		for (const key of candidate[section] ?? []) {
			if (forbidden.some((fragment) => key.includes(fragment))) {
				throw new Error("deterministic math bundled dependency is forbidden");
			}
		}
	}
	if (
		!isDeepStrictEqual(
			candidate.exports?.[contract.manifestTransition.exportKey],
			contract.manifestTransition.exportValue
		)
	) {
		throw new Error("blueprint application export differs");
	}
	if (
		candidate.dependencies?.[contract.manifestTransition.dependencyKey] !== contract.manifestTransition.dependencyValue
	) {
		throw new Error("errors dependency differs");
	}
}

export function auditV1Inventory(v1Policy, currentHashes, contract, releasedPaths = contract.releasedV1CurrentPaths) {
	if (!isDeepStrictEqual(v1Policy.protectedArtifacts, contract.predecessor.protectedArtifacts)) {
		throw new Error("v1 protected inventory count differs");
	}
	if (!isDeepStrictEqual(v1Policy.artifactSha256, contract.predecessor.artifactSha256)) {
		throw new Error("v1 artifact hash count differs");
	}
	if (!isDeepStrictEqual([...releasedPaths].sort(), [...contract.releasedV1CurrentPaths].sort())) {
		throw new Error("v1 release mapping differs");
	}
	const released = new Set(releasedPaths);
	for (const [path, digest] of Object.entries(v1Policy.artifactSha256)) {
		if (!released.has(path) && currentHashes[path] !== digest) {
			throw new Error(`preserved v1 artifact differs: ${path}`);
		}
	}
}

export function auditPredecessorIdentity(identity, contract) {
	for (const key of ["policySha256", "checkerSha256", "workflowSha256", "packageSha256"]) {
		if (identity[key] !== contract.predecessor[key]) throw new Error(`v1 predecessor ${key} differs`);
	}
}

function git(root, ...args) {
	return execFileSync("git", args, {
		cwd: root,
		encoding: "utf8",
		stdio: ["ignore", "pipe", "ignore"],
	}).trim();
}

export function expectedWorkflowSource(contract) {
	return [
		"name: Protocol v3 blueprint numeric determinism freeze",
		"",
		"on:",
		"  pull_request:",
		"    types: [opened, synchronize, reopened, edited, ready_for_review]",
		"",
		"permissions:",
		"  contents: read",
		"",
		"jobs:",
		`  ${contract.workflow.jobId}:`,
		`    name: ${contract.workflow.jobName}`,
		"    runs-on: ubuntu-latest",
		"    timeout-minutes: 10",
		"    steps:",
		"      - uses: actions/checkout@v4",
		"        with:",
		"          fetch-depth: 0",
		"          ref: ${{ github.sha }}",
		"      - uses: pnpm/action-setup@v4",
		"        with:",
		"          version: 10.24.0",
		"      - uses: actions/setup-node@v4",
		"        with:",
		"          node-version: 22",
		"          cache: pnpm",
		"      - run: pnpm install --frozen-lockfile",
		"      - name: Run the governed blueprint numeric determinism freeze",
		"        env:",
		"          BASE_SHA: ${{ github.event.pull_request.base.sha }}",
		`          CHECKER_V2: ${contract.workflow.successorCheckerPath}`,
		"        run: |",
		...contract.workflow.runCommands.map((command) => `          ${command}`),
		"      - run: pnpm exec vitest run tests/eslint-plugin-ts-drp-numeric-determinism-0n-a.test.ts --coverage.enabled=false --exclude '.logs/**'",
		"",
	].join("\n");
}

export const workflowMutantCases = Object.freeze([
	{ id: "trigger-pull-request-target", rejection: "WORKFLOW_TRIGGER" },
	{ id: "permissions-write", rejection: "WORKFLOW_PERMISSIONS" },
	{ id: "job-id-drift", rejection: "WORKFLOW_JOB_IDENTITY" },
	{ id: "checkout-shallow", rejection: "WORKFLOW_CHECKOUT" },
	{ id: "base-sha-unpinned", rejection: "WORKFLOW_BASE_SHA" },
	{ id: "job-continue-on-error", rejection: "WORKFLOW_CONTINUE_ON_ERROR" },
	{ id: "step-continue-on-error", rejection: "WORKFLOW_CONTINUE_ON_ERROR" },
	{ id: "runs-v1", rejection: "WORKFLOW_V1_FORBIDDEN" },
	{ id: "runs-merge-base-copy", rejection: "WORKFLOW_BASE_COPY" },
	{ id: "omits-checker", rejection: "WORKFLOW_RUN_BLOCK" },
	{ id: "run-block-extra-command", rejection: "WORKFLOW_RUN_BLOCK" },
]);

export const workflowIdentityMutantCase = Object.freeze({
	id: "workflow-byte-identity",
	rejection: "WORKFLOW_BYTE_IDENTITY",
});

function parsedWorkflowOwner(document, contract) {
	return document.jobs?.[contract.workflow.jobId];
}

function parsedSuccessorStep(job) {
	return job?.steps?.find((step) => step?.name === "Run the governed blueprint numeric determinism freeze");
}

function runCommands(step) {
	return step.run
		.split("\n")
		.map((line) => line.trim())
		.filter(Boolean);
}

export function mutateWorkflowSource(source, mutantId, contract) {
	const document = parse(source);
	const job = parsedWorkflowOwner(document, contract);
	const step = parsedSuccessorStep(job);
	if (mutantId === "trigger-pull-request-target") {
		document.on.pull_request_target = document.on.pull_request;
		delete document.on.pull_request;
	} else if (mutantId === "permissions-write") {
		document.permissions.contents = "write";
	} else if (mutantId === "job-id-drift") {
		document.jobs[`${contract.workflow.jobId}-mutant`] = job;
		delete document.jobs[contract.workflow.jobId];
	} else if (mutantId === "checkout-shallow") {
		job.steps.find((candidate) => candidate?.uses === "actions/checkout@v4").with["fetch-depth"] = 1;
	} else if (mutantId === "base-sha-unpinned") {
		step.env.BASE_SHA = "HEAD^";
	} else if (mutantId === "job-continue-on-error") {
		job["continue-on-error"] = true;
	} else if (mutantId === "step-continue-on-error") {
		step["continue-on-error"] = true;
	} else {
		const commands = runCommands(step);
		if (mutantId === "runs-v1") commands.push('node "$CHECKER" "$BASE_SHA"');
		else if (mutantId === "runs-merge-base-copy") {
			commands.unshift('git show "$BASE_SHA:$CHECKER_V2" > "$RUNNER_TEMP/check.mjs"');
		} else if (mutantId === "omits-checker") commands[0] = ":";
		else if (mutantId === "run-block-extra-command") commands.push("true");
		else throw new Error(`unknown workflow mutant: ${mutantId}`);
		step.run = `${commands.join("\n")}\n`;
	}
	return stringify(document, { lineWidth: 0 });
}

export function mutateWorkflowIdentitySource(source, contract) {
	const document = parse(source);
	const job = parsedWorkflowOwner(document, contract);
	const setupNode = job.steps.find((step) => step?.uses === "actions/setup-node@v4");
	setupNode.with["node-version"] = 23;
	return stringify(document, { lineWidth: 0 });
}

export function currentSuccessorRed(sourceRoot, contract) {
	const introductionCommits = contract.successorOwners.map((path) =>
		git(sourceRoot, "log", "--format=%H", "--diff-filter=A", "--", path).split("\n").filter(Boolean)
	);
	if (introductionCommits.every((commits) => commits.length === 0)) return git(sourceRoot, "rev-parse", "HEAD");
	if (
		introductionCommits.some((commits) => commits.length !== 1) ||
		new Set(introductionCommits.map(([commitHash]) => commitHash)).size !== 1
	) {
		throw new Error("successor owner introduction is not unique and atomic");
	}
	const introductionParents = git(sourceRoot, "rev-list", "--parents", "-n", "1", introductionCommits[0][0])
		.split(" ")
		.slice(1);
	if (introductionParents.length !== 1) {
		throw new Error("successor owner introduction must have one parent");
	}
	return introductionParents[0];
}

export function auditWorkflowIdentity(source, contract) {
	if (createHash("sha256").update(source).digest("hex") !== contract.workflow.canonicalSha256) {
		throw new Error("WORKFLOW_BYTE_IDENTITY");
	}
}

export function auditWorkflowPolicy(source, contract) {
	let workflow;
	try {
		workflow = parse(source);
	} catch {
		throw new Error("WORKFLOW_YAML");
	}
	if (
		!isDeepStrictEqual(Object.keys(workflow.on ?? {}), ["pull_request"]) ||
		!isDeepStrictEqual(workflow.on.pull_request?.types, [
			"opened",
			"synchronize",
			"reopened",
			"edited",
			"ready_for_review",
		])
	) {
		throw new Error("WORKFLOW_TRIGGER");
	}
	if (!isDeepStrictEqual(workflow.permissions, { contents: "read" })) {
		throw new Error("WORKFLOW_PERMISSIONS");
	}
	if (!isDeepStrictEqual(Object.keys(workflow.jobs ?? {}), [contract.workflow.jobId])) {
		throw new Error("WORKFLOW_JOB_IDENTITY");
	}
	const job = parsedWorkflowOwner(workflow, contract);
	if (job?.name !== contract.workflow.jobName || !Array.isArray(job.steps)) {
		throw new Error("WORKFLOW_JOB_IDENTITY");
	}
	if (job["continue-on-error"] !== undefined || job.steps.some((step) => step?.["continue-on-error"] !== undefined)) {
		throw new Error("WORKFLOW_CONTINUE_ON_ERROR");
	}
	if (job.permissions !== undefined || job.steps.some((step) => step?.permissions !== undefined)) {
		throw new Error("WORKFLOW_PERMISSIONS");
	}
	const checkout = job.steps.filter((step) => step?.uses === "actions/checkout@v4");
	if (
		checkout.length !== 1 ||
		checkout[0].with?.["fetch-depth"] !== 0 ||
		checkout[0].with?.ref !== "${{ github.sha }}"
	) {
		throw new Error("WORKFLOW_CHECKOUT");
	}
	const step = parsedSuccessorStep(job);
	if (
		step?.env?.BASE_SHA !== "${{ github.event.pull_request.base.sha }}" ||
		step?.env?.CHECKER_V2 !== contract.workflow.successorCheckerPath ||
		typeof step?.run !== "string"
	) {
		throw new Error("WORKFLOW_BASE_SHA");
	}
	const commands = runCommands(step);
	if (commands.some((command) => command.includes('$CHECKER"') || command.includes(contract.predecessor.checkerPath))) {
		throw new Error("WORKFLOW_V1_FORBIDDEN");
	}
	// Decision row 187: the head checker governs; a merge-base checker copy is forbidden.
	if (commands.some((command) => command.includes('git show "$BASE_SHA:') || command.includes("$RUNNER_TEMP"))) {
		throw new Error("WORKFLOW_BASE_COPY");
	}
	if (!isDeepStrictEqual(commands, contract.workflow.runCommands)) {
		throw new Error("WORKFLOW_RUN_BLOCK");
	}
}
