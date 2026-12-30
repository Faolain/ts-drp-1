/* eslint-disable @typescript-eslint/explicit-function-return-type -- Plain ESM read by Node and the Vitest config; JSDoc carries the types. */
/**
 * The Test Packages workflow runs the root suite as a matrix of shards (`TEST_SHARD=<index>/<count>`), each on its
 * own runner with a 15-minute limit. Vitest's built-in shard cuts the file list into equal counts by path hash, so one
 * shard can draw several of the multi-minute native files while another gets only second-long contract tests. This
 * sequencer packs files into shards by their measured duration instead (longest first, each into the lightest
 * shard), and runs each shard's files longest first so a long file never starts last.
 *
 * `longFiles` lists suites that exceed a shard, share one indivisible reference run or need an isolated runner to
 * meet a fixed functional deadline (the 64-writer and W0 workloads). A shard leaves
 * them out and the Long Tests workflow (.github/workflows/long-tests.yml) runs each of them on its own runner,
 * and the history job replays the immutable protocol suites against their original landing.
 * Together the three routes cover the files of one unsharded run.
 *
 * Every other file lands in exactly one shard: the weights only decide which. A file missing from the table (new or
 * renamed) weighs the table's median, so it runs too. Every file also weighs a fixed second for its import and collection,
 * which its JSON report time leaves out, so the many sub-second files spread over the shards instead of piling into one. Refresh the table from the JSON reports of a complete run
 * (one unsharded run, or every shard of one sharded run):
 * `node scripts/vitest-shard-sequencer.mjs weights <checkout-root-of-that-run> <vitest-json-report>...`.
 * `node scripts/vitest-shard-sequencer.mjs long-files` prints the long files as a JSON array (the workflow matrix).
 * `node scripts/vitest-shard-sequencer.mjs stale <checkout-root-of-that-run> <vitest-json-report>...` prints a GitHub
 * warning for each file that took far longer than its weight. The coverage job runs it; it never fails a build.
 */
import { readFileSync, writeFileSync } from "node:fs";
import { join, relative } from "node:path";
import { pathToFileURL } from "node:url";

import { historicalProtocolV3Tests } from "./protocol-v3-history-files.mjs";

// These run in the mandatory history job, with their original registry and grammar.
const historyFiles = new Set(historicalProtocolV3Tests);
const repositoryRoot = join(import.meta.dirname, "..");
const weightsPath = join(import.meta.dirname, "vitest-shard-weights.json");
/** Seconds of import and collection per file, on top of its measured run time. */
const FILE_OVERHEAD_SECONDS = 1;
// Only shard 1 installs Playwright's three engines in the Test Packages workflow.
// Keep these suites in the coverage merge on a dedicated single-worker runner.
// Keep the install, settlement and Writer turnover benchmarks off competing workers too.
// They retain their coverage settings and their original wall-clock limits.
const singleWorkerFiles = new Set([
	"tests/app-rollover-rebase-chain-skip-native.part5.test.ts",
	"tests/phase-6b-d110c-0c1f5b0u-room-runtime-red.test.ts",
	"tests/protocol-v3-blueprint-conformance-0j-c.test.ts",
	"tests/track-p2-a-authoring-emitter-lint-red.test.ts",
	"tests/track-p2-c-control-selection-corrective-red.test.ts",
	"tests/track-p2-c-generic-conformance-red.test.ts",
	"tests/track-p2-e-guide-integration-red.test.ts",
	"tests/writer-offpath-post-retirement-turnover-native.test.ts",
]);

/**
 * Reads the weights table.
 * @returns Repository-relative test path to seconds, the median for files the table lacks, and the long files.
 */
export function readWeights() {
	const document = JSON.parse(readFileSync(weightsPath, "utf8"));
	const values = Object.values(document.seconds).sort((left, right) => left - right);
	const median = values.length === 0 ? 1 : values[Math.floor(values.length / 2)];
	return { table: document.seconds, median, longFiles: new Set(document.longFiles) };
}

/**
 * Packs weighted items into `count` bins: heaviest first, each into the currently lightest bin (lowest index on a
 * tie). Deterministic for the same items and starting loads, so every shard computes the same packing.
 * @param items - Items with a stable `key` and a `weight` in seconds.
 * @param count - Number of bins.
 * @param loads - Starting load of each bin (seconds already packed into it); defaults to empty bins.
 * @returns The bins, each with its total `load` and its `items` in packing order.
 */
export function packByWeight(items, count, loads = Array.from({ length: count }, () => 0)) {
	const ordered = [...items].sort(
		(left, right) => right.weight - left.weight || (left.key < right.key ? -1 : left.key > right.key ? 1 : 0)
	);
	const bins = loads.map((load) => ({ load, items: [] }));
	for (const item of ordered) {
		let lightest = bins[0];
		for (const bin of bins) if (bin.load < lightest.load) lightest = bin;
		lightest.load += item.weight;
		lightest.items.push(item);
	}
	return bins;
}

/**
 * Repository-relative path of a test file, with forward slashes.
 * @param moduleId - Absolute path of the test file.
 * @returns The relative path.
 */
const repositoryPath = (moduleId) => relative(repositoryRoot, moduleId).split("\\").join("/");

/** A Vitest `sequence.sequencer` (the TestSequencer interface; no import of Vitest itself, since configs that import the root config load this module too). */
export class DurationShardSequencer {
	#weights = readWeights();
	/** Seconds already packed into each shard by earlier pools of this run (Vitest calls `shard` once per pool, in a fixed pool order). */
	#loads = undefined;

	/**
	 * @param ctx - The Vitest instance.
	 */
	constructor(ctx) {
		this.ctx = ctx;
	}

	/**
	 * Weighs one test file.
	 * @param specification - Vitest test specification.
	 * @returns Its stable key (project and repository-relative path) and measured or median seconds plus the per-file overhead.
	 */
	#weigh(specification) {
		const path = repositoryPath(specification.moduleId);
		return {
			specification,
			key: `${specification.project.name}:${path}`,
			weight: (this.#weights.table[path] ?? this.#weights.median) + FILE_OVERHEAD_SECONDS,
		};
	}

	/**
	 * Selects this shard's files from a duration-balanced packing of files outside the long and history jobs.
	 * @param files - Every test file of one pool.
	 * @returns A promise of the files of shard `config.shard.index`.
	 */
	shard(files) {
		const { index, count } = this.ctx.config.shard;
		// The browser hooks and nested ESLint controls have fixed deadlines. In
		// the matrix, reserve the first runner across *all* Vitest pools. Local
		// 1/1 runs still execute the browser and ordinary suites together.
		const reserved = count > 1 ? 1 : 0;
		const serial = [];
		const remaining = [];
		for (const file of files) {
			const path = repositoryPath(file.moduleId);
			if (this.#weights.longFiles.has(path) || historyFiles.has(path)) continue;
			if (reserved && singleWorkerFiles.has(path)) serial.push(file);
			else remaining.push(this.#weigh(file));
		}
		if (reserved && index === 1) return Promise.resolve(serial);
		const bins = packByWeight(remaining, count - reserved, this.#loads);
		this.#loads = bins.map((bin) => bin.load);
		return Promise.resolve(bins[index - 1 - reserved].items.map((item) => item.specification));
	}

	/**
	 * Orders files longest first.
	 * @param files - The files to run.
	 * @returns A promise of the files, heaviest first, ties by key.
	 */
	sort(files) {
		return Promise.resolve(
			packByWeight(
				files.map((file) => this.#weigh(file)),
				1
			)[0].items.map((item) => item.specification)
		);
	}
}

/**
 * Reads the seconds each file took from Vitest JSON reports. A file reported more than once keeps its largest time.
 * @param reportRoot - Checkout root of the run that wrote the reports (their file names are absolute).
 * @param reportPaths - The JSON reports.
 * @returns Repository-relative test path to seconds.
 */
function reportedSeconds(reportRoot, reportPaths) {
	const seconds = {};
	for (const reportPath of reportPaths) {
		for (const file of JSON.parse(readFileSync(reportPath, "utf8")).testResults) {
			const path = relative(reportRoot, file.name).split("\\").join("/");
			const elapsed = Math.max(0, (file.endTime ?? 0) - (file.startTime ?? 0)) / 1000;
			seconds[path] = Math.max(seconds[path] ?? 0, Math.round(elapsed * 10) / 10);
		}
	}
	return seconds;
}

/**
 * Finds the files whose weight hides a long run: more than twice the packed seconds and at least a minute over them.
 * One hosted runner can be about 1.6 times slower than the median one, so an accurate weight stays below both bounds.
 * @param seconds - Measured seconds of each file.
 * @param weights - The weights table, as `readWeights` returns it.
 * @returns The files with their measured and packed seconds, largest excess first.
 */
export function staleWeights(seconds, { table, median, longFiles } = readWeights()) {
	return Object.entries(seconds)
		.filter(([path]) => !longFiles.has(path))
		.map(([path, measured]) => ({ path, measured, weight: table[path] ?? median, listed: path in table }))
		.filter(({ measured, weight }) => measured > 2 * weight && measured - weight >= 60)
		.sort((left, right) => right.measured - right.weight - (left.measured - left.weight));
}

/**
 * Rewrites the measured seconds of the weights table from the Vitest JSON reports (`--reporter=json`) of one complete
 * run, keeping its long files.
 * @param reportRoot - Checkout root of the run that wrote the reports (their file names are absolute).
 * @param reportPaths - The JSON reports.
 */
function writeWeights(reportRoot, reportPaths) {
	const previous = JSON.parse(readFileSync(weightsPath, "utf8"));
	const seconds = reportedSeconds(reportRoot, reportPaths);
	const sorted = Object.fromEntries(Object.entries(seconds).sort(([left], [right]) => (left < right ? -1 : 1)));
	const document = { source: previous.source, longFiles: previous.longFiles, seconds: sorted };
	writeFileSync(weightsPath, `${JSON.stringify(document, null, "\t")}\n`);
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
	const [command, ...rest] = process.argv.slice(2);
	if (command === "weights") writeWeights(rest[0], rest.slice(1));
	else if (command === "long-files") process.stdout.write(`${JSON.stringify([...readWeights().longFiles])}\n`);
	else if (command === "stale") {
		for (const { path, measured, weight, listed } of staleWeights(reportedSeconds(rest[0], rest.slice(1))))
			process.stdout.write(
				`::warning file=scripts/vitest-shard-weights.json::${path} took ${measured} s; the shards pack it as ${weight} s (${listed ? "stale" : "not in the table"})\n`
			);
	} else
		throw new Error(
			"usage: vitest-shard-sequencer.mjs weights <report-root> <report.json>... | stale <report-root> <report.json>... | long-files"
		);
}
