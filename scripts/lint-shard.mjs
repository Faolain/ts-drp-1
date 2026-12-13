#!/usr/bin/env node
// Runs `eslint .` as one of three rule shards, so the Code quality job lints on three runners at once.
//
//   node scripts/lint-shard.mjs cycles     import/no-cycle only
//   node scripts/lint-shard.mjs prettier   prettier/prettier only
//   node scripts/lint-shard.mjs rest       every other rule, plus parse errors and file-wide disable directives
//   ... --json FILE                        also write the shard's results as eslint JSON (to compare with `eslint . -f json`)
//
// Why rules, not files: most of `eslint .`'s time is shared work that any subset of files pays again (the
// module graph import/no-cycle walks, the type checker the typed rules query), so a third of the files took
// 89% of the whole run. Each rule runs on its own, file by file, so the three shards together report exactly
// what `eslint .` reports: every shard lints the same files (`.`) with the same config, and turns off only
// the rules another shard owns (a rule's own per-file settings, including "off" for some files, are kept).
// Reports that do not belong to one rule are given to exactly one shard:
// - a parse error (fatal) is reported by `rest` only;
// - "unused eslint-disable directive" naming rules goes to the shard that owns any of those rules (another
//   shard never ran them, so its verdict means nothing);
// - an unused file-wide or line-wide directive that names no rule depends on every rule, so `rest` re-lints
//   just those files with the whole config and keeps that verdict, and the other shards drop it.
// Exit status follows the eslint CLI: 2 on a crash, 1 when any error is reported, 0 otherwise (warnings alone
// do not fail, as `eslint .` without --max-warnings).
import { ESLint } from "eslint";
import { writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

// `eslint .` from the CLI is a single run for typescript-eslint (inferred from the eslint bin path or CI=true), so each
// TypeScript program is built once. A script calling the ESLint API is not recognised as one and gets watch programs,
// which re-check program state for every file: each shard then took 670-800 s against 382 s for the whole `eslint .`
// (2026-12-05, 8-vCPU box), and files outside the tsconfig got a different parse-error text. Declare the single run,
// as the CLI does (no --fix here, so the CLI would too).
process.env.TSESTREE_SINGLE_RUN ??= "true";

const repo = resolve(fileURLToPath(new URL("..", import.meta.url)));
const SHARDS = { cycles: ["import/no-cycle"], prettier: ["prettier/prettier"] };
const shard = process.argv[2];
if (!(shard in SHARDS) && shard !== "rest") {
	console.error("usage: lint-shard.mjs cycles|prettier|rest");
	process.exit(2);
}
const owned = new Set(Object.values(SHARDS).flat());
const myRules = new Set(SHARDS[shard] ?? []);
// A rule is this shard's when the shard names it, or, for `rest`, when no other shard does.

// Every rule any config object sets: a rule no object sets is not active, so these are all the rules to divide.
const { default: config } = await import(pathToFileURL(resolve(repo, "eslint.config.mjs")).href);
const configured = new Set(config.flatMap((entry) => Object.keys(entry.rules ?? {})));
const off = Object.fromEntries(
	[...configured]
		.filter((rule) => (shard === "rest" ? owned.has(rule) : !myRules.has(rule)))
		.map((rule) => [rule, "off"])
);

// An unused-directive report names the rules it is about in quotes; one that names none is about every rule.
const UNUSED = /^Unused eslint-(?:disable|enable) directive/;
const NAMED = /'([^']+)'/g;
const BLANKET = /^Unused eslint-(?:disable|enable) directive[^']*$/;

try {
	const eslint = new ESLint({ cwd: repo, overrideConfig: [{ rules: off }] });
	let results = await eslint.lintFiles(["."]);
	if (shard === "rest") {
		// A directive that names no rule is unused only if no rule at all reported under it: re-lint those files whole.
		const blanket = results
			.filter((r) => r.messages.some((m) => m.ruleId === null && BLANKET.test(m.message)))
			.map((r) => r.filePath);
		if (blanket.length > 0) {
			const whole = new Map((await new ESLint({ cwd: repo }).lintFiles(blanket)).map((r) => [r.filePath, r]));
			results = results.map((r) =>
				whole.has(r.filePath)
					? {
							...r,
							messages: [
								...r.messages.filter((m) => !(m.ruleId === null && BLANKET.test(m.message))),
								...whole.get(r.filePath).messages.filter((m) => m.ruleId === null && BLANKET.test(m.message)),
							].sort((x, y) => x.line - y.line || x.column - y.column),
						}
					: r
			);
		}
	}
	// Keep this shard's messages and recount: a rule this shard ran (the others are off here); a parse error in `rest`;
	// an unused directive in the shard that owns one of the rules it names (`rest` when it names none); anything else
	// in `rest`.
	results = results.map((result) => {
		const messages = result.messages.filter((m) => {
			if (m.ruleId !== null) return true;
			if (m.fatal || !UNUSED.test(m.message)) return shard === "rest";
			const rules = [...m.message.matchAll(NAMED)].map((match) => match[1]);
			if (rules.length === 0) return shard === "rest";
			return rules.some((rule) => (shard === "rest" ? !owned.has(rule) : myRules.has(rule)));
		});
		return {
			...result,
			messages,
			errorCount: messages.filter((m) => m.severity === 2).length,
			fatalErrorCount: messages.filter((m) => m.fatal).length,
			warningCount: messages.filter((m) => m.severity === 1).length,
			fixableErrorCount: messages.filter((m) => m.severity === 2 && m.fix !== undefined).length,
			fixableWarningCount: messages.filter((m) => m.severity === 1 && m.fix !== undefined).length,
		};
	});
	const formatter = await eslint.loadFormatter("stylish");
	const report = await formatter.format(results);
	const json = process.argv.indexOf("--json");
	if (json > 0) writeFileSync(process.argv[json + 1], JSON.stringify(results));
	console.log(`lint-shard ${shard}: ${results.length} files`);
	if (report) console.log(report);
	process.exitCode = results.some((r) => r.errorCount > 0) ? 1 : 0;
} catch (error) {
	console.error(error);
	process.exitCode = 2;
}
