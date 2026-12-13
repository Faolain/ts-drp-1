#!/usr/bin/env node

/* eslint-disable @typescript-eslint/explicit-function-return-type */

// Governed freeze gate (decision row 187). A freeze job runs this from the pull request's head:
// - every protected file must match its pin in the gate's versioned policy;
// - a change to a protected file (or to the protected set) must come with a policy change;
// - a policy change appends history entries, each citing a decision row of the decision log, and together
//   naming every protected file the pull request changed.
// Nothing here trusts the merge base's checker, so a stale base never blocks its own repair; nothing changes a
// protected byte without a pin and a row, so the intent of the old merge-base-pinned gates is kept.

import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { isDeepStrictEqual } from "node:util";

export const GOVERNED_FREEZE_SCHEMA = "ts-drp-governed-freeze-v1";
export const GOVERNED_FREEZE_EVALUATOR_PATH = "packages/protocol-v3/scripts/governed-freeze.mjs";
const DECISION_TABLE_HEADER = "| # | Decision | By | Why | Result |";
const POLICY_KEYS = ["decisionLog", "gate", "history", "protected", "schemaVersion", "version"];
const ENTRY_KEYS = ["paths", "reason", "row", "version"];

function isRecord(value) {
	return value !== null && typeof value === "object" && !Array.isArray(value);
}

function isDigest(value) {
	return typeof value === "string" && /^[0-9a-f]{64}$/u.test(value);
}

function isPositiveInteger(value) {
	return Number.isSafeInteger(value) && value > 0;
}

function isRepositoryPath(value) {
	return (
		typeof value === "string" &&
		value.length > 0 &&
		!value.startsWith("/") &&
		!value.split("/").some((part) => part === "" || part === "." || part === "..")
	);
}

function isSortedUnique(values) {
	return values.every((value, index) => index === 0 || values[index - 1] < value);
}

/**
 * The SHA-256 of some bytes, as lowercase hex.
 * @param bytes - The bytes.
 * @returns The digest.
 */
export function sha256(bytes) {
	return createHash("sha256").update(bytes).digest("hex");
}

/**
 * The decision rows of the decision log: the numbers in the first column of its decision table.
 * @param text - The decision log (docs/realtime-latency/README.md).
 * @returns The row numbers, in order of appearance.
 */
export function decisionRowsOf(text) {
	const rows = [];
	let inTable = false;
	for (const line of text.split("\n")) {
		if (line.trim() === DECISION_TABLE_HEADER) {
			inTable = true;
			continue;
		}
		if (!inTable) continue;
		if (!line.startsWith("|")) break;
		const match = /^\| (?<row>[1-9][0-9]*) \|/u.exec(line);
		if (match?.groups !== undefined) rows.push(Number(match.groups.row));
	}
	return rows;
}

/**
 * Structural errors of a governed freeze policy.
 * @param policy - The parsed policy.
 * @param policyPath - The policy's repository path (a policy never pins itself).
 * @returns Every structural error; empty when the policy is well formed.
 */
export function governedPolicyErrors(policy, policyPath) {
	if (!isRecord(policy)) return ["policy is not a JSON object"];
	const errors = [];
	if (!isDeepStrictEqual(Object.keys(policy).sort(), POLICY_KEYS)) errors.push("policy key set differs");
	if (policy.schemaVersion !== GOVERNED_FREEZE_SCHEMA) errors.push("policy schemaVersion differs");
	if (typeof policy.gate !== "string" || policy.gate.length === 0) errors.push("policy gate is malformed");
	if (!isRepositoryPath(policy.decisionLog)) errors.push("policy decisionLog is malformed");
	if (!isPositiveInteger(policy.version)) errors.push("policy version is malformed");
	if (!isRecord(policy.protected) || Object.keys(policy.protected).length === 0) {
		errors.push("policy protected map is malformed");
	} else {
		const paths = Object.keys(policy.protected);
		if (!isSortedUnique(paths)) errors.push("policy protected paths are not sorted");
		for (const [path, digest] of Object.entries(policy.protected)) {
			if (!isRepositoryPath(path) || !isDigest(digest)) errors.push(`policy pin is malformed: ${path}`);
		}
		if (Object.hasOwn(policy.protected, policyPath)) errors.push("policy pins itself");
	}
	if (!Array.isArray(policy.history) || policy.history.length !== policy.version) {
		errors.push("policy history does not hold one entry per version");
	} else {
		policy.history.forEach((entry, index) => {
			const label = `policy history entry ${index + 1}`;
			if (!isRecord(entry) || !isDeepStrictEqual(Object.keys(entry).sort(), ENTRY_KEYS)) {
				errors.push(`${label} key set differs`);
				return;
			}
			if (entry.version !== index + 1) errors.push(`${label} version differs`);
			if (!isPositiveInteger(entry.row)) errors.push(`${label} row is malformed`);
			if (typeof entry.reason !== "string" || entry.reason.trim().length === 0) {
				errors.push(`${label} reason is empty`);
			}
			if (
				!Array.isArray(entry.paths) ||
				!entry.paths.every((path) => isRepositoryPath(path)) ||
				!isSortedUnique(entry.paths)
			) {
				errors.push(`${label} paths are not a sorted list of repository paths`);
			}
		});
	}
	return errors;
}

/**
 * Pure evaluation of one pull request against a governed freeze policy.
 * @param input - The content-addressed comparison.
 * @param input.policyPath - The policy's repository path.
 * @param input.base - The merge base: `policy` (parsed, or undefined when absent), `policySha256` (or undefined) and
 *   `digests` (path to digest, null when absent) for every path either policy protects.
 * @param input.head - The head, in the same form.
 * @param input.rows - The decision rows of the head's decision log.
 * @param input.requiredProtected - Paths the head policy must protect (the gate's own checker, workflow, evaluator).
 * @returns `{accepted, errors, changed, newEntries}`; `changed` lists the protected paths this pull request changed.
 */
export function evaluateGovernedFreeze({ policyPath, base, head, rows, requiredProtected = [] }) {
	const errors = governedPolicyErrors(head.policy, policyPath).map((error) => `head ${error}`);
	if (errors.length > 0) return { accepted: false, errors, changed: [], newEntries: [] };
	const headPolicy = head.policy;
	for (const path of requiredProtected) {
		if (!Object.hasOwn(headPolicy.protected, path)) errors.push(`head policy does not protect ${path}`);
	}
	// R1: the head pins every protected byte.
	for (const [path, pin] of Object.entries(headPolicy.protected)) {
		const digest = head.digests[path];
		if (digest === null || digest === undefined) errors.push(`protected file is absent at head: ${path}`);
		else if (digest !== pin) errors.push(`protected file differs from its pin: ${path}`);
	}
	// R2: every history entry cites a decision row.
	const rowSet = new Set(rows);
	for (const entry of headPolicy.history) {
		if (!rowSet.has(entry.row)) {
			errors.push(
				`history version ${entry.version} cites row ${entry.row}, which is not a decision row of ${headPolicy.decisionLog}`
			);
		}
	}
	// R3: the change set, against the merge base.
	const basePolicy =
		base.policy !== undefined && governedPolicyErrors(base.policy, policyPath).length === 0 ? base.policy : undefined;
	const baseProtected = basePolicy?.protected ?? {};
	const governedPaths = [...new Set([...Object.keys(baseProtected), ...Object.keys(headPolicy.protected)])].sort();
	const changed = governedPaths.filter(
		(path) =>
			(base.digests[path] ?? null) !== (head.digests[path] ?? null) ||
			Object.hasOwn(baseProtected, path) !== Object.hasOwn(headPolicy.protected, path)
	);
	let newEntries = [];
	if (base.policySha256 !== undefined && base.policySha256 === head.policySha256) {
		for (const path of changed) errors.push(`protected file changed without a policy change: ${path}`);
	} else {
		if (basePolicy !== undefined) {
			if (headPolicy.gate !== basePolicy.gate) errors.push("policy gate identity changed");
			if (headPolicy.version <= basePolicy.version) errors.push("policy changed without a new version");
			if (!isDeepStrictEqual(headPolicy.history.slice(0, basePolicy.history.length), basePolicy.history)) {
				errors.push("policy history is not an append-only extension of the merge base's history");
			}
			newEntries = headPolicy.history.slice(basePolicy.history.length);
		} else {
			newEntries = headPolicy.history;
		}
		const recorded = new Set(newEntries.flatMap((entry) => entry.paths));
		for (const path of changed) {
			if (!recorded.has(path)) errors.push(`changed protected file is not named by a new history entry: ${path}`);
		}
		for (const entry of newEntries) {
			for (const path of entry.paths) {
				if (!governedPaths.includes(path)) {
					errors.push(`history version ${entry.version} names a path the gate does not protect: ${path}`);
				}
			}
		}
	}
	return { accepted: errors.length === 0, errors, changed, newEntries };
}

function git(repositoryRoot, args, options = {}) {
	return execFileSync("git", args, {
		cwd: repositoryRoot,
		maxBuffer: 64 * 1024 * 1024,
		stdio: ["ignore", "pipe", "pipe"],
		...options,
	});
}

function blobAt(repositoryRoot, revision, path) {
	try {
		return git(repositoryRoot, ["show", `${revision}:${path}`], { stdio: ["ignore", "pipe", "ignore"] });
	} catch {
		return undefined;
	}
}

function regularFileDigestAt(repositoryRoot, revision, path) {
	const entry = git(repositoryRoot, ["ls-tree", revision, "--", path]).toString("utf8").trim();
	if (entry === "") return null;
	// A protected path must be one regular, non-executable blob: a symlink or tree is never pinned bytes.
	if (!entry.startsWith("100644 blob ")) return `not-a-regular-file:${entry.split(/\s/u)[0]}`;
	return sha256(git(repositoryRoot, ["show", `${revision}:${path}`]));
}

/**
 * Evaluate the committed head (`HEAD`) of a repository against a governed freeze policy, relative to the merge base
 * with `base`. Protected files and the policy must have no uncommitted changes, so the result is about commits.
 * @param options - The repository and gate.
 * @param options.repositoryRoot - The repository root.
 * @param options.policyPath - The gate's governed policy.
 * @param options.base - The pull request's base revision.
 * @param options.requiredProtected - Paths the gate's policy must protect.
 * @returns The evaluation (see evaluateGovernedFreeze) plus `mergeBase`.
 */
export function evaluateRepositoryGovernedFreeze({ repositoryRoot, policyPath, base, requiredProtected = [] }) {
	const baseCommit = git(repositoryRoot, ["rev-parse", "--verify", `${base}^{commit}`])
		.toString("utf8")
		.trim();
	const mergeBase = git(repositoryRoot, ["merge-base", baseCommit, "HEAD"]).toString("utf8").trim();
	const headPolicyBytes = blobAt(repositoryRoot, "HEAD", policyPath);
	if (headPolicyBytes === undefined) {
		return {
			accepted: false,
			errors: [`governed policy is absent at head: ${policyPath}`],
			changed: [],
			newEntries: [],
		};
	}
	let headPolicy;
	try {
		headPolicy = JSON.parse(headPolicyBytes.toString("utf8"));
	} catch {
		return { accepted: false, errors: ["head policy is not valid JSON"], changed: [], newEntries: [] };
	}
	const basePolicyBytes = blobAt(repositoryRoot, mergeBase, policyPath);
	let basePolicy;
	if (basePolicyBytes !== undefined) {
		try {
			basePolicy = JSON.parse(basePolicyBytes.toString("utf8"));
		} catch {
			basePolicy = undefined;
		}
	}
	const paths = [
		...new Set([
			...(isRecord(basePolicy?.protected) ? Object.keys(basePolicy.protected) : []),
			...(isRecord(headPolicy?.protected) ? Object.keys(headPolicy.protected) : []),
		]),
	].filter((path) => isRepositoryPath(path));
	const dirty = paths.length === 0 ? "" : git(repositoryRoot, ["status", "--porcelain=v1", "--", policyPath, ...paths]);
	if (dirty.toString("utf8").trim() !== "") {
		return {
			accepted: false,
			errors: [`protected files have uncommitted changes:\n${dirty.toString("utf8").trimEnd()}`],
			changed: [],
			newEntries: [],
			mergeBase,
		};
	}
	const decisionLog = isRepositoryPath(headPolicy?.decisionLog) ? headPolicy.decisionLog : undefined;
	const decisionLogBytes = decisionLog === undefined ? undefined : blobAt(repositoryRoot, "HEAD", decisionLog);
	const evaluation = evaluateGovernedFreeze({
		policyPath,
		base: {
			policy: basePolicy,
			policySha256: basePolicyBytes === undefined ? undefined : sha256(basePolicyBytes),
			digests: Object.fromEntries(paths.map((path) => [path, regularFileDigestAt(repositoryRoot, mergeBase, path)])),
		},
		head: {
			policy: headPolicy,
			policySha256: sha256(headPolicyBytes),
			digests: Object.fromEntries(paths.map((path) => [path, regularFileDigestAt(repositoryRoot, "HEAD", path)])),
		},
		rows: decisionLogBytes === undefined ? [] : decisionRowsOf(decisionLogBytes.toString("utf8")),
		requiredProtected,
	});
	return { ...evaluation, mergeBase };
}

/**
 * Run the gate and throw a single message naming every error when it does not accept.
 * @param options - As for evaluateRepositoryGovernedFreeze, plus `label` for messages.
 * @returns The accepted evaluation.
 */
export function requireGovernedFreeze(options) {
	const evaluation = evaluateRepositoryGovernedFreeze(options);
	if (!evaluation.accepted) {
		throw new Error(
			`${options.label ?? options.policyPath} governed freeze violation:\n- ${evaluation.errors.join("\n- ")}`
		);
	}
	return evaluation;
}

const invokedPath = process.argv[1] === undefined ? undefined : resolve(process.argv[1]);
if (invokedPath === fileURLToPath(import.meta.url)) {
	// CLI: governed-freeze.mjs <policy-path> <base-revision>
	try {
		const [policyPath, base = "HEAD^"] = process.argv.slice(2);
		if (policyPath === undefined) throw new Error("usage: governed-freeze.mjs <policy-path> [base-revision]");
		const repositoryRoot = git(process.cwd(), ["rev-parse", "--show-toplevel"]).toString("utf8").trim();
		const evaluation = requireGovernedFreeze({ repositoryRoot, policyPath, base });
		process.stdout.write(
			`governed freeze passed: ${policyPath} (${evaluation.mergeBase.slice(0, 12)}..HEAD, ${evaluation.changed.length} protected files changed)\n`
		);
	} catch (error) {
		process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
		process.exitCode = 1;
	}
}
