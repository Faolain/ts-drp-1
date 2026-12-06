/**
 * The Test Packages workflow runs the whole root suite as a matrix of shards
 * (`TEST_SHARD=<index>/<count>`), each on its own runner. Vitest's built-in
 * shard cuts the file list into equal counts by path hash, so one shard can
 * draw several of the multi-minute native files while another gets only
 * second-long contract tests. This sequencer packs files into shards by their
 * measured duration instead (longest first, each into the lightest shard), and
 * runs each shard's files longest first so a long file never starts last.
 *
 * Every file still lands in exactly one shard: the weights only decide which.
 * A file missing from the weights table (new or renamed) weighs the table's
 * median, so it runs too; refresh the table from a full run's JSON report with
 * `node scripts/vitest-shard-sequencer.mjs <vitest-json-report> [checkout-root-of-that-run]`.
 */
import { readFileSync, writeFileSync } from "node:fs";
import { join, relative } from "node:path";
import { pathToFileURL } from "node:url";

const repositoryRoot = join(import.meta.dirname, "..");
const weightsPath = join(import.meta.dirname, "vitest-shard-weights.json");

/**
 * Reads the measured per-file seconds.
 * @returns Repository-relative test path to seconds, and the median for files the table lacks.
 */
function readWeights() {
	const table = JSON.parse(readFileSync(weightsPath, "utf8")).seconds;
	const values = Object.values(table).sort((left, right) => left - right);
	const median = values.length === 0 ? 1 : values[Math.floor(values.length / 2)];
	return { table, median };
}

/**
 * Packs weighted items into `count` bins: heaviest first, each into the currently lightest bin
 * (lowest index on a tie). Deterministic for the same items, so every shard computes the same packing.
 * @param items - Items with a stable `key` and a `weight` in seconds.
 * @param count - Number of bins.
 * @returns The bins, each with its total `load` and its `items` in packing order.
 */
export function packByWeight(items, count) {
	const ordered = [...items].sort(
		(left, right) => right.weight - left.weight || (left.key < right.key ? -1 : left.key > right.key ? 1 : 0)
	);
	const bins = Array.from({ length: count }, () => ({ load: 0, items: [] }));
	for (const item of ordered) {
		let lightest = bins[0];
		for (const bin of bins) if (bin.load < lightest.load) lightest = bin;
		lightest.load += item.weight;
		lightest.items.push(item);
	}
	return bins;
}

/** A Vitest `sequence.sequencer` (the TestSequencer interface; no import of Vitest itself, since configs that import the root config load this module too). */
export class DurationShardSequencer {
	#weights = readWeights();

	/**
	 * @param ctx - The Vitest instance.
	 */
	constructor(ctx) {
		this.ctx = ctx;
	}

	/**
	 * Weighs one test file.
	 * @param specification - Vitest test specification.
	 * @returns Its stable key (project and repository-relative path) and measured or median seconds.
	 */
	#weigh(specification) {
		const path = relative(repositoryRoot, specification.moduleId).split("\\").join("/");
		return {
			specification,
			key: `${specification.project.name}:${path}`,
			weight: this.#weights.table[path] ?? this.#weights.median,
		};
	}

	/**
	 * Selects this shard's files from a duration-balanced packing of all of them.
	 * @param files - Every test file of one pool.
	 * @returns The files of shard `config.shard.index`.
	 */
	async shard(files) {
		const { index, count } = this.ctx.config.shard;
		const bins = packByWeight(
			files.map((file) => this.#weigh(file)),
			count
		);
		return bins[index - 1].items.map((item) => item.specification);
	}

	/**
	 * Orders files longest first.
	 * @param files - The files to run.
	 * @returns The files, heaviest first, ties by key.
	 */
	async sort(files) {
		return packByWeight(
			files.map((file) => this.#weigh(file)),
			1
		)[0].items.map((item) => item.specification);
	}
}

/**
 * Writes the weights table from a Vitest JSON report (`--reporter=json`).
 * @param reportPath - Path of the JSON report of a full, unsharded run.
 * @param reportRoot - Checkout root of the run that wrote the report (its file names are absolute).
 */
function writeWeights(reportPath, reportRoot = repositoryRoot) {
	const report = JSON.parse(readFileSync(reportPath, "utf8"));
	const seconds = {};
	for (const file of report.testResults) {
		const path = relative(reportRoot, file.name).split("\\").join("/");
		const elapsed = Math.max(0, (file.endTime ?? 0) - (file.startTime ?? 0)) / 1000;
		seconds[path] = Math.max(seconds[path] ?? 0, Math.round(elapsed * 10) / 10);
	}
	const sorted = Object.fromEntries(Object.entries(seconds).sort(([left], [right]) => (left < right ? -1 : 1)));
	writeFileSync(weightsPath, `${JSON.stringify({ source: "vitest JSON report of a full root run", seconds: sorted }, null, "\t")}\n`);
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) writeWeights(process.argv[2], process.argv[3]);
