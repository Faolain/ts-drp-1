#!/usr/bin/env node

/* eslint-disable @typescript-eslint/explicit-function-return-type */

// Freeze checker of acceptance profile ts-drp-ed25519-acceptance-v2, the governed successor of
// ts-drp-ed25519-acceptance-v1 (docs/protocol/ed25519-acceptance-profile-v3-successor-v2.md). It requires:
//   - the predecessor's protected artifacts to stay byte-identical to the predecessor policy's own pins;
//   - every successor artifact to match its pin in freeze-policy-ed25519-profile-v2.json;
//   - the successor bundle to be added atomically, and never changed afterwards (a change is a new successor);
//   - the protocol-v3 adapter (src/internal/ed25519-verify.ts) to route through the pinned wrapper, and no other
//     protocol-v3 source to call noble's verify directly;
//   - the workflow to run this checker from the merge base and the differential corpus's fast tier.

import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { isDeepStrictEqual } from "node:util";

const repositoryRoot =
	process.env.PROTOCOL_V3_ED25519_PROFILE_V2_REPOSITORY_ROOT === undefined
		? resolve(dirname(fileURLToPath(import.meta.url)), "../../..")
		: resolve(process.env.PROTOCOL_V3_ED25519_PROFILE_V2_REPOSITORY_ROOT);

const checkerPath = "packages/protocol-v3/scripts/check-ed25519-profile-v2-freeze.mjs";
const policyPath = "packages/protocol-v3/conformance/freeze-policy-ed25519-profile-v2.json";
const addendumPath = "docs/protocol/ed25519-acceptance-profile-v3-successor-v2.md";
const amendmentPath = "docs/protocol/ed25519-acceptance-profile-v3-successor-v2.json";
const workflowPath = ".github/workflows/protocol-v3-ed25519-profile-v2.yml";
const wrapperPath = "packages/protocol-v3/src/internal/ed25519-strict-native.ts";
const adapterPath = "packages/protocol-v3/src/internal/ed25519-verify.ts";
const differentialPath = "tests/protocol-v3-ed25519-strict-native-differential.test.ts";
const nativeTestPath = "tests/protocol-v3-ed25519-strict-native.test.ts";
const corpusDirectory = "tests/fixtures/ed25519-differential";

const protectedArtifacts = Object.freeze([
	addendumPath,
	amendmentPath,
	policyPath,
	checkerPath,
	workflowPath,
	wrapperPath,
	differentialPath,
	nativeTestPath,
	`${corpusDirectory}/corpus.mjs`,
	`${corpusDirectory}/checks.mjs`,
	`${corpusDirectory}/worker.mjs`,
	`${corpusDirectory}/ed25519_test.json`,
	`${corpusDirectory}/vectors.txt`,
	`${corpusDirectory}/zip215.json`,
	`${corpusDirectory}/edge-cases.json`,
]);
const hashPinnedArtifacts = Object.freeze(protectedArtifacts.filter((path) => path !== policyPath));

const predecessor = Object.freeze({
	profileId: "ts-drp-ed25519-acceptance-v1",
	policyPath: "packages/protocol-v3/conformance/freeze-policy-ed25519-profile-v1.json",
	policySha256: "4d303714c6e5ef31fdabcbd37f4840d2ac8c4738a4b4b49fb3c735f90b9fb519",
});

const profile = Object.freeze({
	id: "ts-drp-ed25519-acceptance-v2",
	predecessorId: predecessor.profileId,
	protocolMajor: 3,
	suiteId: "ed25519-sha256-v3",
	acceptedSet: "identical-to-ts-drp-ed25519-acceptance-v1",
	nobleCall: "ed25519.verify(signature, rawRegisteredDigest, publicKey, { zip215: false })",
	nativeEngines: ["node-openssl"],
	fallbackAdmission: "noble-zip215-false",
	approval: "approved under owner standing rule #28 (2026-12-04)",
});

const addendumStatements = Object.freeze([
	profile.id,
	profile.predecessorId,
	profile.nobleCall,
	profile.approval,
	"The accepted set is identical to",
	"y >= p",
	"x = 0 with the sign bit set",
	"S >= L",
	"the 8 small-order points",
	"any native refusal, native error, or a host without an evidenced native engine",
	"no wire change and no version gate",
	"MUST NOT add a blanket",
]);

function sha256(bytes) {
	return createHash("sha256").update(bytes).digest("hex");
}

function isRecord(value) {
	return value !== null && typeof value === "object" && !Array.isArray(value);
}

function isDigest(value) {
	return typeof value === "string" && /^[0-9a-f]{64}$/u.test(value);
}

function fail(message) {
	throw new Error(`protocol-v3 Ed25519 profile v2 freeze violation: ${message}`);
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

/**
 * Pure content-addressed evaluator: every protected successor artifact keeps its base digest.
 * @param root0 - The content-addressed comparison.
 * @param root0.base - Digests from the protected base.
 * @param root0.head - Digests from the proposed head.
 * @returns A stable acceptance result and all detected errors.
 */
export function evaluateEd25519ProfileV2Freeze({ base, head }) {
	const errors = [];
	if (!isRecord(base) || !isRecord(head)) return { accepted: false, errors: ["base and head must be records"] };
	for (const path of protectedArtifacts) {
		if (!isDigest(base[path])) errors.push(`protected successor base is absent or malformed: ${path}`);
		else if (!isDigest(head[path])) errors.push(`protected successor head is absent or malformed: ${path}`);
		else if (base[path] !== head[path]) errors.push(`protected successor drift: ${path}`);
	}
	return { accepted: errors.length === 0, errors };
}

function validatePredecessor(read, label) {
	const policyBytes = read(predecessor.policyPath);
	if (policyBytes === undefined || sha256(policyBytes) !== predecessor.policySha256) {
		fail(`${label} predecessor policy bytes drifted: ${predecessor.policyPath}`);
	}
	const policy = parseJson(policyBytes, `${label} ${predecessor.policyPath}`);
	if (policy.profileId !== predecessor.profileId || !isRecord(policy.artifactSha256)) {
		fail(`${label} predecessor policy identity is malformed`);
	}
	for (const [path, expected] of Object.entries(policy.artifactSha256)) {
		const bytes = read(path);
		if (bytes === undefined || sha256(bytes) !== expected) fail(`${label} predecessor artifact drifted: ${path}`);
	}
}

function validateWorkflow(source) {
	const requiredFragments = [
		"name: Protocol v3 Ed25519 acceptance profile v2",
		"pull_request:",
		"schedule:",
		"fetch-depth: 0",
		"BASE_SHA: ${{ github.event.pull_request.base.sha }}",
		`CHECKER: ${checkerPath}`,
		`POLICY: ${policyPath}`,
		// Decision row 190: the governed freeze policy is the change control; this checker validates the head.
		"GOVERNED_POLICY: packages/protocol-v3/conformance/governed-freeze/protocol-v3-ed25519-profile-v2.json",
		'node packages/protocol-v3/scripts/governed-freeze-job.mjs "$GOVERNED_POLICY" "$BASE_SHA"',
		'node "$CHECKER" HEAD',
		`npx vitest run ${differentialPath} ${nativeTestPath}`,
		"ED25519_DIFFERENTIAL_FUZZ: 1000000",
	];
	for (const fragment of requiredFragments) {
		if (!source.includes(fragment)) fail(`workflow omits required structure: ${fragment}`);
	}
	for (const forbidden of [
		/\bpull_request_target\b/u,
		/\bcontinue-on-error\b/u,
		/^\s+[A-Za-z-]+:\s+write\s*$/mu,
		/RUNNER_TEMP/u,
	]) {
		if (forbidden.test(source)) fail(`workflow contains forbidden structure: ${forbidden}`);
	}
}

function sourceFiles(directory) {
	const out = [];
	for (const name of readdirSync(join(repositoryRoot, directory))) {
		const path = `${directory}/${name}`;
		if (statSync(join(repositoryRoot, path)).isDirectory()) out.push(...sourceFiles(path));
		else if (path.endsWith(".ts")) out.push(path);
	}
	return out;
}

/**
 * Source text without comments (block and line), so a documented noble call is not mistaken for a call site.
 * @param source - Source text.
 * @returns The text with comments removed.
 */
function code(source) {
	return source.replace(/\/\*[\s\S]*?\*\//gu, "").replace(/(^|[^:"'`])\/\/.*$/gmu, "$1");
}

/**
 * The adapter routes through the pinned wrapper, and no other protocol-v3 source verifies with noble directly.
 * @param read - Reads a repository path's bytes (working tree or revision).
 * @param label - Names the tree in failures.
 * @param scanSources - Also scans every protocol-v3 source in the working tree.
 */
function validateAdapter(read, label, scanSources) {
	const adapter = read(adapterPath)?.toString("utf8");
	if (adapter === undefined) fail(`${label} adapter is absent: ${adapterPath}`);
	if (!adapter.includes('from "./ed25519-strict-native.js"') || !adapter.includes("verifyEd25519StrictTraced(")) {
		fail(`${label} adapter does not route through the pinned wrapper`);
	}
	if (!adapter.includes(profile.id)) fail(`${label} adapter does not name ${profile.id}`);
	if (/\bed25519\.verify\(/u.test(code(adapter))) fail(`${label} adapter verifies with noble directly`);
	if (!scanSources) return;
	for (const path of sourceFiles("packages/protocol-v3/src")) {
		if (path === wrapperPath) continue;
		if (/\bed25519\.verify\(/u.test(code(readFileSync(join(repositoryRoot, path), "utf8")))) {
			fail(`${label} ${path} verifies with noble outside the ${profile.id} wrapper`);
		}
	}
}

function validateBundle(read, label, runningCheckerBytes, scanSources) {
	validatePredecessor(read, label);
	for (const path of protectedArtifacts)
		if (read(path) === undefined) fail(`${label} successor closure is incomplete: ${path}`);
	const policyBytes = read(policyPath);
	const policy = parseJson(policyBytes, `${label} ${policyPath}`);
	const amendment = parseJson(read(amendmentPath), `${label} ${amendmentPath}`);
	const addendumBytes = read(addendumPath);
	const addendum = addendumBytes.toString("utf8");

	if (policy.schemaVersion !== "ts-drp-ed25519-profile-freeze-v2" || policy.profileId !== profile.id) {
		fail(`${label} policy identity is malformed`);
	}
	if (!isDeepStrictEqual(policy.predecessor, predecessor)) fail(`${label} policy predecessor binding differs`);
	if (!isDeepStrictEqual(policy.protectedArtifacts, protectedArtifacts)) fail(`${label} protectedArtifacts differs`);
	if (
		!isRecord(policy.artifactSha256) ||
		!isDeepStrictEqual(Object.keys(policy.artifactSha256).sort(), [...hashPinnedArtifacts].sort())
	) {
		fail(`${label} artifactSha256 must pin exactly the non-policy successor artifacts`);
	}
	for (const path of hashPinnedArtifacts) {
		const expected = policy.artifactSha256[path];
		if (!isDigest(expected) || sha256(read(path)) !== expected) fail(`${label} artifact pin is stale: ${path}`);
	}
	if (policy.checkerSha256 !== policy.artifactSha256[checkerPath]) {
		fail(`${label} checkerSha256 differs from the checker artifact pin`);
	}
	if (runningCheckerBytes !== undefined && sha256(runningCheckerBytes) !== policy.checkerSha256) {
		fail(`${label} running checker differs from its policy pin`);
	}

	for (const statement of addendumStatements) {
		if (!addendum.includes(statement)) fail(`${label} addendum omits: ${statement}`);
	}
	for (const [key, value] of Object.entries({
		profileId: profile.id,
		predecessorProfileId: profile.predecessorId,
		protocolMajor: profile.protocolMajor,
		suiteId: profile.suiteId,
		acceptedSet: profile.acceptedSet,
		nobleCall: profile.nobleCall,
		nativeEngines: profile.nativeEngines,
		fallbackAdmission: profile.fallbackAdmission,
		approval: profile.approval,
		addendumPath,
		addendumSha256: sha256(addendumBytes),
		governancePolicyPath: policyPath,
		wrapperPath,
		adapterPath,
	})) {
		if (!isDeepStrictEqual(amendment[key], value)) fail(`${label} amendment differs at ${key}`);
	}
	validateAdapter(read, label, scanSources);
	validateWorkflow(read(workflowPath).toString("utf8"));
	return { policyBytes };
}

function git(args) {
	return execFileSync("git", args, { cwd: repositoryRoot, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
}

function readRevisionFile(revision, path) {
	try {
		// The corpus's sign.input vectors are 2.4 MB: past execFileSync's default 1 MiB buffer.
		return execFileSync("git", ["show", `${revision}:${path}`], {
			cwd: repositoryRoot,
			maxBuffer: 256 * 1024 * 1024,
			stdio: ["ignore", "pipe", "ignore"],
		});
	} catch {
		return undefined;
	}
}

function readWorkingFile(path) {
	const absolutePath = join(repositoryRoot, path);
	return existsSync(absolutePath) && statSync(absolutePath).isFile() ? readFileSync(absolutePath) : undefined;
}

function isTracked(path) {
	try {
		execFileSync("git", ["ls-files", "--error-unmatch", "--", path], { cwd: repositoryRoot, stdio: "ignore" });
		return true;
	} catch {
		return false;
	}
}

const digestMap = (read) =>
	Object.fromEntries(
		protectedArtifacts.map((path) => [path, read(path) === undefined ? undefined : sha256(read(path))])
	);

function runCli() {
	const baseReference =
		process.argv[2] ??
		process.env.GITHUB_BASE_SHA ??
		(process.env.GITHUB_BASE_REF === undefined ? "HEAD^" : `origin/${process.env.GITHUB_BASE_REF}`);
	const mergeBase = git(["merge-base", baseReference, "HEAD"]);
	const readBase = (path) => readRevisionFile(mergeBase, path);
	const basePresence = protectedArtifacts.filter((path) => readBase(path) !== undefined);
	const runningCheckerBytes = readFileSync(fileURLToPath(import.meta.url));
	for (const path of protectedArtifacts)
		if (!isTracked(path)) fail(`protected successor artifact is untracked: ${path}`);

	if (basePresence.length === 0) {
		validateBundle(readWorkingFile, "bootstrap current", runningCheckerBytes, true);
		process.stdout.write(`protocol-v3 Ed25519 profile v2 bootstrap passed (${mergeBase.slice(0, 12)}..working-tree)\n`);
		return;
	}
	if (basePresence.length !== protectedArtifacts.length) fail("merge-base contains a partial successor closure");
	const baseBundle = validateBundle(readBase, "merge-base", runningCheckerBytes, false);
	const currentBundle = validateBundle(readWorkingFile, "working tree", runningCheckerBytes, true);
	if (!isDeepStrictEqual(currentBundle.policyBytes, baseBundle.policyBytes)) fail("successor freeze policy changed");
	const evaluation = evaluateEd25519ProfileV2Freeze({ base: digestMap(readBase), head: digestMap(readWorkingFile) });
	if (!evaluation.accepted) fail(evaluation.errors.join("; "));
	process.stdout.write(`protocol-v3 Ed25519 profile v2 freeze passed (${mergeBase.slice(0, 12)}..working-tree)\n`);
}

const invokedPath = process.argv[1] === undefined ? undefined : resolve(process.argv[1]);
if (invokedPath === fileURLToPath(import.meta.url)) {
	try {
		runCli();
	} catch (error) {
		process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
		process.exitCode = 1;
	}
}
