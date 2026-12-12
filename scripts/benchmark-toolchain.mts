#!/usr/bin/env node
import { nativeCompiler } from "drp-native-compiler";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { availableParallelism, tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

const { values } = parseArgs({
	options: {
		package: { type: "string", default: "canonical" },
		runs: { type: "string", default: "3" },
		suite: { type: "string", default: "all" },
		help: { type: "boolean" },
	},
});
if (values.help) {
	console.log(`node scripts/benchmark-toolchain.mts [--package canonical] [--runs 3] [--suite all|compiler|lint]
Requires macOS or Linux with /usr/bin/time. Build workspace dependencies first.
Each pair uses fresh output, then a no-change rebuild, then a cold no-emit check.
Lint runs target identical source paths under each tool's own rules. JSON goes to stdout.`);
	process.exit(0);
}

const { package: name, suite } = values;
const runs = Number(values.runs);
if (
	!/^[a-z0-9-]+$/.test(name) ||
	!Number.isSafeInteger(runs) ||
	runs < 1 ||
	!["all", "compiler", "lint"].includes(suite)
) {
	throw new Error("Invalid options. See --help.");
}
const root = fileURLToPath(new URL("../", import.meta.url));
const project = `packages/${name}`;
const build = existsSync(join(root, project, "tsconfig.build.json")) ? "tsconfig.build.json" : "tsconfig.json";
const files =
	suite === "compiler"
		? []
		: readdirSync(join(root, project, "src"), { recursive: true, encoding: "utf8" })
				.filter((file) => /\.[cm]?[jt]sx?$/.test(file))
				.map((file) => `${project}/src/${file}`)
				.sort();
if (suite !== "compiler" && !files.length) throw new Error("No sources to lint");
const mac = process.platform === "darwin";
const samples: { run: number; tool: string; task: string; wallMs: number; peakMiB: number }[] = [];
const versions: Record<string, string> = {};

// Include CLI launcher startup in each fresh process.
function measure(run: number, tool: string, task: string, command: string[]): void {
	const start = performance.now();
	const result = spawnSync("/usr/bin/time", [...(mac ? ["-l"] : ["-f", "peakKiB=%M"]), ...command], {
		cwd: root,
		encoding: "utf8",
		env: { ...process.env, LC_ALL: "C" },
		maxBuffer: 16 * 1024 * 1024,
	});
	const wallMs = Math.round(performance.now() - start);
	if (result.error) throw result.error;
	const peak = mac ? /(\d+)\s+maximum resident set size/.exec(result.stderr) : /peakKiB=(\d+)/.exec(result.stderr);
	if (!peak || result.status !== 0) {
		throw new Error(`${task} (${tool}) failed or missing peak RSS\n${result.stdout}\n${result.stderr}`);
	}
	const peakMiB = Math.round(Number(peak[1]) / (mac ? 1048576 : 1024));
	samples.push({ run, tool, task, wallMs, peakMiB });
	console.error(`${run}/${runs} ${tool} ${task} ${wallMs}ms ${peakMiB}MiB`);
}

const compilers = suite === "lint" ? [] : ["typescript", "@typescript/native"];
const linters = suite === "compiler" ? [] : ["eslint", "oxlint"];
for (const tool of [...compilers, ...linters]) {
	versions[tool] = JSON.parse(
		readFileSync(
			tool === "@typescript/native"
				? join(nativeCompiler, "../../package.json")
				: join(root, "node_modules", tool, "package.json"),
			"utf8"
		)
	).version;
}

for (let run = 1; run <= runs; run++) {
	for (const tool of compilers) {
		const temp = mkdtempSync(join(tmpdir(), "drp-toolchain-"));
		try {
			const compiler = [
				process.execPath,
				tool === "@typescript/native" ? nativeCompiler : "node_modules/typescript/bin/tsc",
				"--pretty",
				"false",
				"--incremental",
			];
			const emit = [
				...compiler,
				"-p",
				`${project}/${build}`,
				"--outDir",
				join(temp, "dist"),
				"--tsBuildInfoFile",
				join(temp, "build.tsbuildinfo"),
			];
			measure(run, tool, "clean", emit);
			if (!existsSync(join(temp, "build.tsbuildinfo")) || !existsSync(join(temp, "dist")))
				throw new Error("Missing build output");
			measure(run, tool, "incremental", emit);
			measure(run, tool, "typecheck", [
				...compiler,
				"-p",
				`${project}/tsconfig.json`,
				"--noEmit",
				"--tsBuildInfoFile",
				join(temp, "check.tsbuildinfo"),
			]);
		} finally {
			rmSync(temp, { recursive: true, force: true });
		}
	}
	for (const tool of linters) measure(run, tool, "lint", [`node_modules/.bin/${tool}`, ...files]);
	compilers.reverse();
	linters.reverse();
}

console.log(
	JSON.stringify(
		{
			node: process.version,
			platform: process.platform,
			arch: process.arch,
			cpus: availableParallelism(),
			versions,
			project,
			build,
			lintFiles: files.length,
			nativeTypes: compilers.length ? ["*"] : undefined,
			runs,
			samples,
		},
		null,
		2
	)
);
