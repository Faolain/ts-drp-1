import { createMemoryBenchmarkResult, type MemoryBenchmarkResult } from "@ts-drp/utils/memory-benchmark";
import { fork } from "node:child_process";

const ITERATIONS_PER_TEST = 2;
const NUM_MESSAGES = [5];

// Separate processes keep peak RSS attributable to each peer.
async function runPair(rate: number): Promise<number[]> {
	const children = [];
	const results: Promise<number>[] = [];
	let announce!: (address: string) => void;
	const ready = new Promise<string>((resolve) => {
		announce = resolve;
	});
	try {
		for (const seed of ["peer1", "peer2"]) {
			const args = [seed, String(rate)];
			if (seed === "peer2")
				args.push(
					await Promise.race([
						ready,
						results[0].then((): never => {
							throw new Error("Missing peer address");
						}),
					])
				);
			const child = fork(new URL("./memory-tests/node.ts", import.meta.url), args, {
				stdio: ["ignore", "ignore", "inherit", "ipc"],
				timeout: 45000,
			});
			children.push(child);
			const result = new Promise<number>((resolve, reject) => {
				let rss = 0;
				child.on("message", (value) => {
					if (typeof value === "string") announce(value);
					if (typeof value === "number") rss = value;
				});
				child.once("error", reject);
				child.once("close", (code) => {
					if (code === 0 && rss > 0) resolve(rss);
					else reject(new Error(`${seed} failed to report peak RSS (exit ${code})`));
				});
			});

			results.push(result);
		}
		return await Promise.all(results);
	} finally {
		for (const child of children) if (child.exitCode === null) child.kill();
	}
}

async function main(): Promise<void> {
	const benchmarkResults: MemoryBenchmarkResult[] = [];
	for (const numMessages of NUM_MESSAGES) {
		const memoryResults: number[] = [];
		for (let i = 0; i < ITERATIONS_PER_TEST; i++) memoryResults.push(...(await runPair(numMessages)));

		if (memoryResults.length > 0) {
			benchmarkResults.push(
				createMemoryBenchmarkResult(
					`DRPNode sending ${numMessages} messages per second memory usage`,
					memoryResults,
					"MB",
					1024
				)
			);
		} else {
			throw new Error(`No node memory results received for ${numMessages} messages per second`);
		}
	}

	process.stdout.write(`${JSON.stringify(benchmarkResults)}\n`);
}

main().catch((error: unknown) => {
	console.error(error);
	process.exitCode = 1;
});
