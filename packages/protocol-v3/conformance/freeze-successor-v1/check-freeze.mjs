/* eslint-disable @typescript-eslint/explicit-function-return-type */
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync, realpathSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const ownerDirectory = "packages/protocol-v3/conformance/freeze-successor-v1";
const repositoryRoot = realpathSync(
	resolve(
		process.env.PROTOCOL_V3_FREEZE_SUCCESSOR_REPOSITORY_ROOT ?? dirname(fileURLToPath(import.meta.url)),
		process.env.PROTOCOL_V3_FREEZE_SUCCESSOR_REPOSITORY_ROOT === undefined ? "../../../.." : "."
	)
);
const policyPath = `${ownerDirectory}/freeze-policy.json`;
const profilePath = `${ownerDirectory}/profile.json`;
// Decision row 192: change control moved to the governed freeze policy
// (packages/protocol-v3/conformance/governed-freeze/protocol-v3-freeze-successor.json, rule of row 187). This checker
// validates the checked-out head: `node check-freeze.mjs HEAD`.
const headPlaceholder = "<head>";
const expectedOwnerPaths = ["check-freeze.mjs", "freeze-policy.json", "profile.json", "spec.md"]
	.map((file) => `${ownerDirectory}/${file}`)
	.sort();

function fail(message) {
	throw new Error(`protocol-v3 freeze successor violation: ${message}`);
}

function sha256(bytes) {
	return createHash("sha256").update(bytes).digest("hex");
}

function command(executable, args, options = {}) {
	return spawnSync(executable, args, {
		cwd: repositoryRoot,
		encoding: options.encoding ?? null,
		env: { ...process.env, ...options.env },
		maxBuffer: options.maxBuffer ?? 16 * 1024 * 1024,
		timeout: options.timeout ?? 60_000,
	});
}

function gitBytes(...args) {
	const result = command("git", args);
	if (result.error !== undefined || result.signal !== null || result.status !== 0 || result.stderr.length !== 0) {
		fail(`git evidence unavailable: ${args[0] ?? "unknown"}`);
	}
	return result.stdout;
}

function gitText(...args) {
	return gitBytes(...args)
		.toString("utf8")
		.trim();
}

function exactKeys(value, keys, label) {
	if (value === null || typeof value !== "object" || Array.isArray(value)) fail(`${label} shape differs`);
	if (JSON.stringify(Object.keys(value).sort()) !== JSON.stringify([...keys].sort())) fail(`${label} keys differ`);
}

function parseJson(path, label) {
	try {
		return JSON.parse(readFileSync(resolve(repositoryRoot, path), "utf8"));
	} catch {
		fail(`${label} is unavailable or malformed`);
	}
}

function treeEntryOrUndefined(revision, path) {
	const bytes = gitBytes("--literal-pathspecs", "ls-tree", "-z", "--full-tree", revision, "--", path);
	if (bytes.length === 0) return undefined;
	if (bytes.at(-1) !== 0 || bytes.subarray(0, -1).includes(0)) {
		fail(`governed entry differs: ${path}`);
	}
	const record = bytes.subarray(0, -1).toString("utf8");
	const match = /^([0-7]{6}) (\S+) ([0-9a-f]{40})\t(.+)$/u.exec(record);
	if (match === null || match[4] !== path) fail(`governed entry differs: ${path}`);
	return { mode: match[1], object: match[3], path: match[4], type: match[2] };
}

function treeEntry(revision, path) {
	const entry = treeEntryOrUndefined(revision, path);
	if (entry === undefined) fail(`governed entry differs: ${path}`);
	return entry;
}

function blobBytes(object, path) {
	const result = command("git", ["cat-file", "blob", object]);
	if (result.error !== undefined || result.signal !== null || result.status !== 0 || result.stderr.length !== 0) {
		fail(`governed blob unavailable: ${path}`);
	}
	return result.stdout;
}

if (process.argv.length !== 3 || process.argv[2] !== "HEAD") fail("usage: check-freeze.mjs HEAD");
const releaseTip = gitText("rev-parse", "HEAD");
if (!/^[0-9a-f]{40}$/u.test(releaseTip)) fail("head identity differs");
if (gitText("status", "--porcelain=v1", "--untracked-files=no") !== "") fail("tracked worktree is dirty");

const policy = parseJson(policyPath, "freeze policy");
const profile = parseJson(profilePath, "successor profile");
exactKeys(
	policy,
	["schemaVersion", "profile", "checker", "workflows", "protectedArtifacts", "checkerSha256", "artifactSha256"],
	"freeze policy"
);
if (policy.schemaVersion !== "ts-drp-protocol-v3-freeze-successor-v3") fail("freeze policy schema differs");
if (policy.profile !== "freeze-successor-v1" || policy.checker !== "check-freeze.mjs") {
	fail("freeze policy owner differs");
}
exactKeys(profile, ["schemaVersion", "rootCheckers"], "successor profile");
if (profile.schemaVersion !== "ts-drp-protocol-v3-freeze-successor-profile-v3") {
	fail("successor profile schema differs");
}

const actualOwnerPaths = gitText("ls-tree", "-r", "--name-only", releaseTip, "--", ownerDirectory)
	.split("\n")
	.filter(Boolean)
	.sort();
if (JSON.stringify(actualOwnerPaths) !== JSON.stringify(expectedOwnerPaths)) fail("owner path inventory differs");

if (
	!Array.isArray(policy.protectedArtifacts) ||
	new Set(policy.protectedArtifacts).size !== policy.protectedArtifacts.length
) {
	fail("protected artifact inventory differs");
}
if (!expectedOwnerPaths.every((path) => policy.protectedArtifacts.includes(path))) fail("owner protection differs");
if (!Array.isArray(policy.workflows) || policy.workflows.length !== 5) fail("workflow inventory differs");
if (!policy.workflows.every((path) => policy.protectedArtifacts.includes(path))) fail("workflow protection differs");
if (
	policy.artifactSha256 === null ||
	typeof policy.artifactSha256 !== "object" ||
	Array.isArray(policy.artifactSha256)
) {
	fail("artifact hash inventory differs");
}
const checkerPath = `${ownerDirectory}/${policy.checker}`;
const expectedHashPaths = policy.protectedArtifacts
	.filter((path) => path !== policyPath && path !== checkerPath)
	.sort();
if (JSON.stringify(Object.keys(policy.artifactSha256).sort()) !== JSON.stringify(expectedHashPaths)) {
	fail("artifact hash inventory differs");
}

for (const path of policy.protectedArtifacts) {
	const entry = treeEntry(releaseTip, path);
	if (entry.mode !== "100644" || entry.type !== "blob") fail(`governed object class differs: ${path}`);
	const bytes = blobBytes(entry.object, path);
	if (!bytes.equals(readFileSync(resolve(repositoryRoot, path)))) fail(`worktree artifact differs: ${path}`);
	if (path === policyPath) continue;
	const expected = path === checkerPath ? policy.checkerSha256 : policy.artifactSha256[path];
	if (typeof expected !== "string" || !/^[0-9a-f]{64}$/u.test(expected) || sha256(bytes) !== expected) {
		fail(`governed artifact hash differs: ${path}`);
	}
}

if (!Array.isArray(profile.rootCheckers) || profile.rootCheckers.length !== 2) fail("root checker roster differs");
for (const evidence of profile.rootCheckers) {
	exactKeys(
		evidence,
		["id", "checker", "checkerObject", "checkerSha256", "base", "environment", "stdout"],
		"root checker evidence"
	);
	const checkerEntry = treeEntry(releaseTip, evidence.checker);
	if (
		checkerEntry.mode !== "100644" ||
		checkerEntry.type !== "blob" ||
		checkerEntry.object !== evidence.checkerObject ||
		sha256(blobBytes(checkerEntry.object, evidence.checker)) !== evidence.checkerSha256
	) {
		fail(`root checker identity differs: ${evidence.id}`);
	}
	if (evidence.base !== "HEAD" || typeof evidence.stdout !== "string" || !evidence.stdout.includes(headPlaceholder)) {
		fail(`root checker base differs: ${evidence.id}`);
	}
	const result = command(process.execPath, [resolve(repositoryRoot, evidence.checker), evidence.base], {
		encoding: "utf8",
		env: { [evidence.environment]: repositoryRoot },
		maxBuffer: 4 * 1024 * 1024,
		timeout: 60_000,
	});
	if (
		result.error !== undefined ||
		result.signal !== null ||
		result.status !== 0 ||
		result.stderr !== "" ||
		result.stdout !== evidence.stdout.replace(headPlaceholder, releaseTip.slice(0, 12))
	) {
		fail(`current root checker evidence differs: ${evidence.id}`);
	}
}

process.stdout.write(`protocol-v3 freeze successor: PASS (HEAD ${releaseTip.slice(0, 12)})\n`);
