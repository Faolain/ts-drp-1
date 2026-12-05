#!/usr/bin/env node

/* eslint-disable @typescript-eslint/explicit-function-return-type */

import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, readFileSync, statSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { isDeepStrictEqual } from "node:util";

const repositoryRoot =
	process.env.PROTOCOL_V3_BLUEPRINT_ARTIFACT_PROFILE_REPOSITORY_ROOT === undefined
		? resolve(dirname(fileURLToPath(import.meta.url)), "../../..")
		: resolve(process.env.PROTOCOL_V3_BLUEPRINT_ARTIFACT_PROFILE_REPOSITORY_ROOT);

const addendumPath = "docs/protocol/blueprint-artifact-profile-v3.md";
const amendmentPath = "docs/protocol/blueprint-artifact-profile-v3.json";
const profilePath = "packages/protocol-v3/supplements/blueprint-artifact-profile-v1/profile.json";
const policyPath = "packages/protocol-v3/conformance/freeze-policy-blueprint-artifact-profile-v1.json";
const checkerPath = "packages/protocol-v3/scripts/check-blueprint-artifact-profile-freeze.mjs";
const workflowPath = ".github/workflows/protocol-v3-blueprint-artifact-profile.yml";
const redPath = "tests/protocol-v3-blueprint-runtime-0j-b.test.ts";
const contractPath = "tests/fixtures/phase-0j-b-v3/blueprint-runtime-contract.json";
const artifactPath = "tests/fixtures/phase-0j-b-v3/chat-blueprint.mjs";
const typeAuditPath = "tests/fixtures/phase-0j-b-v3/public-entry-type-audit.ts";
const typeAuditConfigPath = "tests/fixtures/phase-0j-b-v3/tsconfig.public-entry-audit.json";
const governedPolicyPath = "packages/protocol-v3/conformance/governed-freeze/blueprint-artifact-profile.json";

const protectedArtifacts = Object.freeze([
	addendumPath,
	amendmentPath,
	profilePath,
	policyPath,
	checkerPath,
	workflowPath,
	redPath,
	contractPath,
	artifactPath,
	typeAuditPath,
	typeAuditConfigPath,
]);
const hashPinnedArtifacts = Object.freeze(protectedArtifacts.filter((path) => path !== policyPath));
const frozenTuple = Object.freeze({
	checkpoint: "2bd5457ea91091b678ac6c6037752479c8b57d94",
	freezePolicyPath: "packages/protocol-v3/conformance/freeze-policy-v3.json",
	freezePolicySha256: "54aa7e558743e41f4df095efccb81dc30222c526c36de5e6cd55dbfd380d0129",
	protectedPathCount: 47,
	protectedPathStatesSha256: "97f110b22e88a0ba5b3c5aefde59c01d1b1ab3430929f9595d632fa2f1af6d66",
});
const profileIdentity = Object.freeze({
	profileId: "ts-drp-blueprint-artifact-profile-v1",
	protocolMajor: 3,
	artifactDigestDomain: "ts-drp/blueprint-artifact/v3",
	runtimeProfiles: Object.freeze(["ecmascript-2024-sync-shared-state-v1", "ecmascript-2024-sync-v1"]),
});
const sealedRedHashes = Object.freeze({
	[redPath]: "3f1925f7d4f928aad0edc9c4815484d779dec0c98122a76640f7142bf58cd3db",
	[contractPath]: "fadbb2622c268023ee0c29ede03b1455f9aa65cd74d713349763698fb9d10fc9",
	[artifactPath]: "69f15bd856d2aeb2970db15252ab2718fe00b1469f14dab90c91b5347cef758c",
	[typeAuditPath]: "16bb7100eef78791d6cf440dc122c8a7688cf166cd1afb5079f424c45d72c180",
	[typeAuditConfigPath]: "43e3bd46979761347514c75f80e28e6b15692aede6dfd71bdf8bbcb202f9e88a",
});

function sha256(bytes) {
	return createHash("sha256").update(bytes).digest("hex");
}

function isRecord(value) {
	return value !== null && typeof value === "object" && !Array.isArray(value);
}

function isDigest(value) {
	return typeof value === "string" && /^[0-9a-f]{64}$/u.test(value);
}

function sameKeys(actual, expected) {
	return isRecord(actual) && isDeepStrictEqual(Object.keys(actual).sort(), [...expected].sort());
}

function fail(message) {
	throw new Error(`protocol-v3 blueprint artifact profile freeze violation: ${message}`);
}

function parseJson(bytes, label) {
	if (bytes === undefined) fail(`${label} is absent`);
	try {
		const value = JSON.parse(bytes.toString("utf8"));
		if (!isRecord(value)) fail(`${label} must contain a JSON object`);
		return value;
	} catch (error) {
		if (error instanceof SyntaxError) fail(`${label} is not valid JSON`);
		throw error;
	}
}

function requireExactRecord(actual, expected, label) {
	if (!isRecord(actual) || !sameKeys(actual, Object.keys(expected))) {
		fail(`${label} key set differs`);
	}
	for (const [key, value] of Object.entries(expected)) {
		if (!isDeepStrictEqual(actual[key], value)) fail(`${label} differs at ${key}`);
	}
}

function validateFrozenTuple(read, label) {
	const frozenPolicyBytes = read(frozenTuple.freezePolicyPath);
	if (frozenPolicyBytes === undefined || sha256(frozenPolicyBytes) !== frozenTuple.freezePolicySha256) {
		fail(`${label} frozen protocol-v3 policy bytes drifted`);
	}
	const frozenPolicy = parseJson(frozenPolicyBytes, `${label} ${frozenTuple.freezePolicyPath}`);
	if (
		!Array.isArray(frozenPolicy.protectedPaths) ||
		frozenPolicy.protectedPaths.length !== frozenTuple.protectedPathCount
	) {
		fail(`${label} frozen protocol-v3 protected path count drifted`);
	}
	const rows = frozenPolicy.protectedPaths.map((path) => {
		if (typeof path !== "string") fail(`${label} frozen protocol-v3 protected path is malformed`);
		const bytes = read(path);
		return `${path}\0${bytes === undefined ? "ABSENT" : sha256(bytes)}\n`;
	});
	if (sha256(rows.join("")) !== frozenTuple.protectedPathStatesSha256) {
		fail(`${label} frozen protocol-v3 protected path state drifted`);
	}
}

function validateWorkflow(source) {
	const requiredFragments = [
		"name: Protocol v3 blueprint artifact profile freeze",
		"pull_request:",
		"fetch-depth: 0",
		"BASE_SHA: ${{ github.event.pull_request.base.sha }}",
		`CHECKER: ${checkerPath}`,
		'node "$CHECKER" "$BASE_SHA"',
	];
	for (const fragment of requiredFragments) {
		if (!source.includes(fragment)) fail(`workflow omits required structure: ${fragment}`);
	}
	for (const forbidden of [
		/\bpull_request_target\b/u,
		/\bcontinue-on-error\b/u,
		/^\s+[A-Za-z-]+:\s+write\s*$/mu,
		// Row 187: the head checker governs; a merge-base checker copy would make a stale base block its own repair.
		/git show "\$BASE_SHA:/u,
		/\$RUNNER_TEMP/u,
	]) {
		if (forbidden.test(source)) fail(`workflow contains forbidden structure: ${forbidden}`);
	}
}

function validateProfile(profile, label, expectedSchemaVersion) {
	if (profile.schemaVersion !== expectedSchemaVersion) fail(`${label} schemaVersion differs`);
	for (const [key, expected] of Object.entries(profileIdentity)) {
		if (!isDeepStrictEqual(profile[key], expected)) fail(`${label} differs at ${key}`);
	}
	requireExactRecord(profile.frozenTuple, frozenTuple, `${label} frozenTuple`);
	if (
		!isRecord(profile.pureAllowlist) ||
		!sameKeys(profile.pureAllowlist, ["identifiers", "mathMembers"]) ||
		!Array.isArray(profile.pureAllowlist.identifiers) ||
		!Array.isArray(profile.pureAllowlist.mathMembers)
	) {
		fail(`${label} pureAllowlist is malformed`);
	}
	for (const list of [profile.pureAllowlist.identifiers, profile.pureAllowlist.mathMembers]) {
		if (
			list.length === 0 ||
			list.some((entry) => typeof entry !== "string" || entry.length === 0) ||
			new Set(list).size !== list.length
		) {
			fail(`${label} pureAllowlist contains an invalid entry`);
		}
	}
}

function validateBundle(read, label, runningCheckerBytes) {
	validateFrozenTuple(read, label);
	const addendumBytes = read(addendumPath);
	const amendmentBytes = read(amendmentPath);
	const profileBytes = read(profilePath);
	const policyBytes = read(policyPath);
	const checkerBytes = read(checkerPath);
	const workflowBytes = read(workflowPath);
	if (
		addendumBytes === undefined ||
		amendmentBytes === undefined ||
		profileBytes === undefined ||
		policyBytes === undefined ||
		checkerBytes === undefined ||
		workflowBytes === undefined ||
		read(redPath) === undefined ||
		read(contractPath) === undefined ||
		read(artifactPath) === undefined ||
		read(typeAuditPath) === undefined ||
		read(typeAuditConfigPath) === undefined
	) {
		fail(`${label} supplement closure is incomplete`);
	}

	const addendum = addendumBytes.toString("utf8");
	const amendment = parseJson(amendmentBytes, `${label} ${amendmentPath}`);
	const profile = parseJson(profileBytes, `${label} ${profilePath}`);
	const policy = parseJson(policyBytes, `${label} ${policyPath}`);
	validateProfile(profile, `${label} profile`, "ts-drp-blueprint-artifact-profile-v1");
	validateProfile(amendment, `${label} amendment`, "ts-drp-blueprint-artifact-profile-amendment-v1");
	if (!isDeepStrictEqual(amendment.pureAllowlist, profile.pureAllowlist)) {
		fail(`${label} amendment pureAllowlist differs from the runtime profile`);
	}
	for (const required of [
		profile.profileId,
		profile.artifactDigestDomain,
		...profile.runtimeProfiles,
		...profile.pureAllowlist.identifiers,
		...profile.pureAllowlist.mathMembers,
	]) {
		if (!addendum.includes(required)) fail(`${label} addendum omits ${required}`);
	}
	if (
		amendment.schemaVersion !== "ts-drp-blueprint-artifact-profile-amendment-v1" ||
		amendment.addendumPath !== addendumPath ||
		amendment.addendumSha256 !== sha256(addendumBytes) ||
		amendment.profilePath !== profilePath ||
		amendment.profileSha256 !== sha256(profileBytes) ||
		amendment.implementationExport !== "prepareBlueprintRuntime"
	) {
		fail(`${label} amendment binding is stale`);
	}

	if (
		policy.schemaVersion !== "ts-drp-blueprint-artifact-profile-freeze-v1" ||
		policy.profileId !== profileIdentity.profileId
	) {
		fail(`${label} policy identity is malformed`);
	}
	requireExactRecord(policy.frozenTuple, frozenTuple, `${label} policy frozenTuple`);
	if (!isDeepStrictEqual(policy.protectedArtifacts, protectedArtifacts)) {
		fail(`${label} protectedArtifacts differs`);
	}
	if (!sameKeys(policy.artifactSha256, hashPinnedArtifacts)) {
		fail(`${label} artifactSha256 must pin exactly the ten non-policy artifacts`);
	}
	for (const path of hashPinnedArtifacts) {
		const expected = policy.artifactSha256[path];
		const bytes = read(path);
		if (!isDigest(expected) || bytes === undefined || sha256(bytes) !== expected) {
			fail(`${label} artifact pin is stale: ${path}`);
		}
	}
	if (
		policy.checkerSha256 !== policy.artifactSha256[checkerPath] ||
		sha256(runningCheckerBytes) !== policy.checkerSha256
	) {
		fail(`${label} running checker differs from its self-pin`);
	}
	for (const [path, digest] of Object.entries(sealedRedHashes)) {
		if (policy.artifactSha256[path] !== digest) fail(`${label} sealed RED tuple pin drifted: ${path}`);
	}
	validateWorkflow(workflowBytes.toString("utf8"));
	return { policyBytes };
}

function readWorkingFile(path) {
	const absolutePath = join(repositoryRoot, path);
	return existsSync(absolutePath) && statSync(absolutePath).isFile() ? readFileSync(absolutePath) : undefined;
}

function isTracked(path) {
	try {
		execFileSync("git", ["ls-files", "--error-unmatch", "--", path], {
			cwd: repositoryRoot,
			stdio: ["ignore", "ignore", "ignore"],
		});
		return true;
	} catch {
		return false;
	}
}

async function runCli() {
	const baseReference =
		process.argv[2] ??
		process.env.GITHUB_BASE_SHA ??
		(process.env.GITHUB_BASE_REF === undefined ? "HEAD^" : `origin/${process.env.GITHUB_BASE_REF}`);
	for (const path of protectedArtifacts) {
		if (!isTracked(path)) fail(`protected supplement artifact is untracked or index-deleted: ${path}`);
	}
	validateBundle(readWorkingFile, "head", readFileSync(fileURLToPath(import.meta.url)));
	// Decision row 187: the evaluator is loaded from the checked repository (a copy of this checker still loads).
	const { GOVERNED_FREEZE_EVALUATOR_PATH, requireGovernedFreeze } = await import(
		pathToFileURL(join(repositoryRoot, "packages/protocol-v3/scripts/governed-freeze.mjs")).href
	);
	const evaluation = requireGovernedFreeze({
		repositoryRoot,
		policyPath: governedPolicyPath,
		base: baseReference,
		requiredProtected: [...protectedArtifacts, GOVERNED_FREEZE_EVALUATOR_PATH],
		label: "protocol-v3 blueprint artifact profile",
	});
	process.stdout.write(
		`protocol-v3 blueprint artifact profile freeze passed (${evaluation.mergeBase.slice(0, 12)}..HEAD, governed policy version ${evaluation.newEntries.at(-1)?.version ?? "unchanged"})\n`
	);
}

const invokedPath = process.argv[1] === undefined ? undefined : resolve(process.argv[1]);
if (invokedPath === fileURLToPath(import.meta.url)) {
	try {
		await runCli();
	} catch (error) {
		process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
		process.exitCode = 1;
	}
}
