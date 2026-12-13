#!/usr/bin/env node
/* eslint-disable @typescript-eslint/explicit-function-return-type, jsdoc/require-jsdoc -- Plain JavaScript CLI verifier. */
// Verifies docs/production-hardening/shadow-soak-ledger.json schema, monotonic append-only
// accumulation, zero-mismatch nightly reports, and the Phase 6 30-day / 100,000-epoch exit bar.
//
// Usage:
//   node scripts/production-hardening/verify-shadow-soak-ledger.mjs verify-ledger <ledger.json> [--require-exit-bar] [--json]
//   node scripts/production-hardening/verify-shadow-soak-ledger.mjs verify-candidate \
//     --base <current-ledger.json> --report <shadow-run-report.json> --proposed <proposed-shadow-soak-ledger.json> \
//     [--allow-non-nightly-skip] [--json]
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";

export const SHADOW_RUN_SCHEMA_VERSION = 1;
export const SHADOW_NIGHTLY_SHARDS = 100;
export const SHADOW_NIGHTLY_EPOCHS = 10_000;
export const SHADOW_NIGHTLY_REFERENCE_SAMPLES = 1_000;
export const SHADOW_VERTICES_PER_EPOCH = 3;
export const PHASE6_EXIT_MIN_DAYS = 30;
export const PHASE6_EXIT_MIN_EPOCHS = 100_000;

const REPORT_KEYS = Object.freeze([
	"appliedVertices",
	"browsers",
	"completedEpochs",
	"completedShards",
	"date",
	"epochs",
	"mismatches",
	"nonemptyStates",
	"referenceSamples",
	"runtimes",
	"schemaVersion",
	"seed",
	"sha",
	"shards",
	"tier",
]);

const UTC_DATE = /^\d{4}-\d{2}-\d{2}$/u;
const GIT_SHA = /^[0-9a-f]{40}$/u;

function isRecord(value) {
	return value !== null && typeof value === "object" && !Array.isArray(value);
}

function safeNonnegativeInteger(value) {
	return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function isUint32(value) {
	return safeNonnegativeInteger(value) && value <= 0xffff_ffff;
}

export function isValidUtcDate(value) {
	if (typeof value !== "string" || !UTC_DATE.test(value)) return false;
	const parsed = new Date(`${value}T00:00:00.000Z`);
	return !Number.isNaN(parsed.valueOf()) && parsed.toISOString().slice(0, 10) === value;
}

export function deriveShadowSeed(input) {
	if (!isRecord(input) || !isValidUtcDate(input.date) || typeof input.sha !== "string" || !GIT_SHA.test(input.sha)) {
		throw new TypeError("shadow date or sha is invalid");
	}
	let hash = 2_166_136_261;
	for (const character of `${input.date}\0${input.sha}`) {
		hash ^= character.charCodeAt(0);
		hash = Math.imul(hash, 16_777_619);
	}
	return hash >>> 0;
}

function hasClosedReportKeys(value) {
	const keys = Reflect.ownKeys(value);
	return (
		keys.length === REPORT_KEYS.length &&
		keys.every((key, index) => typeof key === "string" && key === REPORT_KEYS[index])
	);
}

function validateRoster(value, allowEmpty, label) {
	if (!Array.isArray(value) || (!allowEmpty && value.length === 0)) {
		throw new TypeError(`shadow ${label} roster is invalid`);
	}
	for (let index = 0; index < value.length; index += 1) {
		const entry = value[index];
		if (
			!Object.hasOwn(value, index) ||
			typeof entry !== "string" ||
			entry.length === 0 ||
			(index > 0 && value[index - 1] >= entry)
		) {
			throw new TypeError(`shadow ${label} roster must be sorted and duplicate-free`);
		}
	}
}

export function validateNightlyReport(value) {
	if (!isRecord(value) || !hasClosedReportKeys(value)) {
		throw new TypeError("shadow report keys or root type are invalid");
	}
	if (value.schemaVersion !== SHADOW_RUN_SCHEMA_VERSION) {
		throw new TypeError(`shadow report schemaVersion must be ${SHADOW_RUN_SCHEMA_VERSION}`);
	}
	if (value.tier !== "nightly") {
		throw new TypeError(`shadow report tier must be nightly, got ${String(value.tier)}`);
	}
	if (!isValidUtcDate(value.date) || typeof value.sha !== "string" || !GIT_SHA.test(value.sha)) {
		throw new TypeError("shadow report date or sha is invalid");
	}
	if (!isUint32(value.seed) || value.seed !== deriveShadowSeed({ date: value.date, sha: value.sha })) {
		throw new TypeError("shadow report seed does not match derived FNV-1a seed");
	}
	if (!Array.isArray(value.mismatches) || value.mismatches.length !== 0) {
		throw new TypeError(
			`shadow report must have zero mismatches, found ${Array.isArray(value.mismatches) ? value.mismatches.length : "invalid"}`
		);
	}
	if (
		value.shards !== SHADOW_NIGHTLY_SHARDS ||
		value.epochs !== SHADOW_NIGHTLY_EPOCHS ||
		value.completedShards !== value.shards ||
		value.completedEpochs !== value.epochs ||
		value.referenceSamples !== SHADOW_NIGHTLY_REFERENCE_SAMPLES ||
		value.nonemptyStates !== value.epochs ||
		value.appliedVertices !== value.epochs * SHADOW_VERTICES_PER_EPOCH
	) {
		throw new TypeError("shadow report nightly counts or completion invariants are invalid");
	}
	validateRoster(value.browsers, true, "browser");
	validateRoster(value.runtimes, false, "runtime");
	return value;
}

export function validateShadowSoakLedger(ledger) {
	if (!Array.isArray(ledger)) {
		throw new TypeError("shadow soak ledger root must be an array");
	}
	let previousDate;
	const identities = new Set();
	let totalEpochs = 0;
	let totalAppliedVertices = 0;
	let totalReferenceSamples = 0;

	for (let index = 0; index < ledger.length; index += 1) {
		if (!Object.hasOwn(ledger, index)) {
			throw new TypeError(`shadow soak ledger entry ${index} is sparse`);
		}
		const entry = validateNightlyReport(ledger[index]);
		if (previousDate !== undefined && entry.date <= previousDate) {
			throw new TypeError(`shadow soak ledger dates must strictly increase: ${entry.date} <= ${previousDate}`);
		}
		const identity = `${entry.date}\0${entry.sha}\0${entry.seed}`;
		if (identities.has(identity)) {
			throw new TypeError(`shadow soak ledger contains duplicate identity at index ${index}`);
		}
		previousDate = entry.date;
		identities.add(identity);
		totalEpochs += entry.completedEpochs;
		totalAppliedVertices += entry.appliedVertices;
		totalReferenceSamples += entry.referenceSamples;
	}

	const distinctDays = ledger.length;
	const daysRemaining = Math.max(0, PHASE6_EXIT_MIN_DAYS - distinctDays);
	const epochsRemaining = Math.max(0, PHASE6_EXIT_MIN_EPOCHS - totalEpochs);
	return Object.freeze({
		distinctDays,
		exitBar: Object.freeze({
			daysRemaining,
			epochsRemaining,
			met: distinctDays >= PHASE6_EXIT_MIN_DAYS && totalEpochs >= PHASE6_EXIT_MIN_EPOCHS,
			minDays: PHASE6_EXIT_MIN_DAYS,
			minEpochs: PHASE6_EXIT_MIN_EPOCHS,
		}),
		firstDate: ledger[0]?.date ?? null,
		lastDate: ledger.at(-1)?.date ?? null,
		rowCount: ledger.length,
		totalAppliedVertices,
		totalEpochs,
		totalMismatches: 0,
		totalReferenceSamples,
		valid: true,
	});
}

function canonicalRowString(row) {
	return JSON.stringify(row);
}

export function verifyLedgerCandidate({ baseLedger, report, proposedLedger }) {
	validateShadowSoakLedger(baseLedger);
	if (!isRecord(report)) {
		throw new TypeError("shadow run report root must be an object");
	}
	if (report.tier !== "nightly") {
		return Object.freeze({
			action: "skip-non-nightly",
			reason: `shadow run tier is ${String(report.tier)}; only nightly runs accumulate in the soak ledger`,
			tier: report.tier,
		});
	}
	const validReport = validateNightlyReport(report);
	const summary = validateShadowSoakLedger(proposedLedger);
	if (proposedLedger.length !== baseLedger.length + 1) {
		throw new TypeError(
			`proposed ledger must append exactly one row (expected ${baseLedger.length + 1}, got ${proposedLedger.length})`
		);
	}
	for (let index = 0; index < baseLedger.length; index += 1) {
		if (canonicalRowString(proposedLedger[index]) !== canonicalRowString(baseLedger[index])) {
			throw new TypeError(`proposed ledger modified existing row ${index}`);
		}
	}
	if (canonicalRowString(proposedLedger[baseLedger.length]) !== canonicalRowString(validReport)) {
		throw new TypeError("proposed ledger appended row does not match shadow run report");
	}
	return Object.freeze({
		action: "accept",
		reportDate: validReport.date,
		reportSeed: validReport.seed,
		reportSha: validReport.sha,
		summary,
	});
}

function readJsonFile(filePath, label) {
	try {
		return JSON.parse(readFileSync(filePath, "utf8"));
	} catch (error) {
		throw new TypeError(
			`failed to read ${label} at ${filePath}: ${error instanceof Error ? error.message : String(error)}`
		);
	}
}

function parseOption(args, name) {
	const index = args.indexOf(`--${name}`);
	if (index < 0 || index + 1 >= args.length || args[index + 1].startsWith("--")) return undefined;
	return args[index + 1];
}

function main(argv) {
	const args = argv.slice(2);
	const command = args[0];
	const emitJson = args.includes("--json");

	if (command === "verify-ledger") {
		const ledgerPath = args[1];
		if (!ledgerPath || ledgerPath.startsWith("--")) {
			throw new TypeError("verify-ledger requires <ledger.json>");
		}
		const requireExitBar = args.includes("--require-exit-bar");
		const ledger = readJsonFile(resolve(ledgerPath), "ledger");
		const summary = validateShadowSoakLedger(ledger);
		if (emitJson) {
			process.stdout.write(`${JSON.stringify(summary, null, 2)}\n`);
		} else {
			process.stdout.write(
				`shadow-soak-ledger: valid (${summary.distinctDays}/${summary.exitBar.minDays} days, ` +
					`${summary.totalEpochs}/${summary.exitBar.minEpochs} epochs, mismatches=${summary.totalMismatches}, ` +
					`exitBarMet=${summary.exitBar.met})\n`
			);
		}
		if (requireExitBar && !summary.exitBar.met) {
			process.stderr.write(
				`Phase 6 shadow soak exit bar not yet met: ${summary.exitBar.daysRemaining} days remaining, ${summary.exitBar.epochsRemaining} epochs remaining\n`
			);
			process.exitCode = 1;
		}
		return;
	}

	if (command === "verify-candidate") {
		const basePath = parseOption(args, "base");
		const reportPath = parseOption(args, "report");
		const proposedPath = parseOption(args, "proposed");
		if (!basePath || !reportPath || !proposedPath) {
			throw new TypeError("verify-candidate requires --base, --report, and --proposed");
		}
		const allowSkip = args.includes("--allow-non-nightly-skip");
		const baseLedger = readJsonFile(resolve(basePath), "base ledger");
		const report = readJsonFile(resolve(reportPath), "shadow report");
		const proposedLedger = readJsonFile(resolve(proposedPath), "proposed ledger");
		const result = verifyLedgerCandidate({ baseLedger, proposedLedger, report });
		if (emitJson) {
			process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
		} else if (result.action === "accept") {
			process.stdout.write(
				`shadow-soak-candidate: accept date=${result.reportDate} sha=${result.reportSha.slice(0, 12)} ` +
					`days=${result.summary.distinctDays}/${result.summary.exitBar.minDays} ` +
					`epochs=${result.summary.totalEpochs}/${result.summary.exitBar.minEpochs}\n`
			);
		} else {
			process.stdout.write(`shadow-soak-candidate: ${result.action} (${result.reason})\n`);
		}
		if (result.action === "skip-non-nightly" && !allowSkip) {
			process.exitCode = 1;
		}
		return;
	}

	throw new TypeError("usage: verify-shadow-soak-ledger.mjs verify-ledger|verify-candidate ...");
}

const isMain = process.argv[1] !== undefined && import.meta.url === pathToFileURL(resolve(process.argv[1])).href;
if (isMain) {
	try {
		main(process.argv);
	} catch (error) {
		process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
		process.exitCode = 1;
	}
}
