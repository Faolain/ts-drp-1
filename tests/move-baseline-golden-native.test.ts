/* eslint-disable @typescript-eslint/explicit-function-return-type -- Measurement harness. */
// Move baseline, GOLDEN side (measure/main-vs-golden-move). Measurement only: no seams, no counts.
//
// The deterministic long-room driver (tests/fixtures/track-m-apps, harness mode, Grid, settlement profile, node
// SQLite host, no network, no timers), set up as tests/per-move-cost-native.test.ts sets it up (rollover off: the
// run stops before the seal; no lull). Every role call is timed on its own, wall (performance.now) and process
// on-CPU (process.cpuUsage, user + system, all threads):
//   writer.issue  = the Writer's room.issue() call until it resolves (stage i: issue to local accept);
//   creator.admit = the creator receiving the Writer's published rows until application acceptance (stage iv's
//                   own work: member move to creator admission, without transport);
//   creator.issue / writer.receive = the same for creator moves (MB_CREATOR_MOVES > 1).
// MB_MOVES (default 64, the Writer's 64-move local backlog bound with a silent creator), MB_WARMUP (default 8).
// MB_CREATOR_MOVES (default 1): the creator moves on the first N ordinals (each also gives the Writer admission
// evidence); 1 = the per-move-cost condition. Output: one MB_GOLDEN_HARNESS JSON line (+ MB_OUT file if set).
import { writeFileSync } from "node:fs";
import { afterEach, expect, it } from "vitest";

import { closeLongRooms, type RoleEndpoint, runLongRoom } from "./fixtures/track-m-apps/app-long-room.js";

afterEach(async () => {
	expect(await closeLongRooms()).toEqual([]);
});

const env = process.env;
const MOVES = Number(env.MB_MOVES ?? 64);
const WARMUP = Number(env.MB_WARMUP ?? 8);
const CREATOR_MOVES = Number(env.MB_CREATOR_MOVES ?? 1);
const STOP = new Error("MB_STOP_BEFORE_SEAL");

const cpuMs = () => {
	const usage = process.cpuUsage();
	return (usage.user + usage.system) / 1000;
};
const q = (sorted: readonly number[], p: number) => sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * p))];
function dist(values: readonly number[]) {
	const sorted = [...values].sort((a, b) => a - b);
	const sum = sorted.reduce((a, b) => a + b, 0);
	return {
		n: sorted.length,
		mean: sum / Math.max(1, sorted.length),
		p50: q(sorted, 0.5),
		p90: q(sorted, 0.9),
		p99: q(sorted, 0.99),
		max: sorted.at(-1),
	};
}

it.skipIf(env.MB_GOLDEN !== "1")(
	"move baseline: per-call wall and on-CPU of issue and admission (harness mode, rollover off)",
	async () => {
		type Sample = { ordinal: number; wall: number; cpu: number };
		const samples = new Map<string, Sample[]>();
		let ordinal = -1;
		const steps = (role: "creator" | "writer", endpoint: RoleEndpoint): RoleEndpoint => {
			const wrapped: Record<string, unknown> = { ...endpoint };
			const timed =
				(name: string, call: (...args: unknown[]) => Promise<unknown>) =>
				async (...args: unknown[]) => {
					const wall = performance.now();
					const cpu = cpuMs();
					const result = await call(...args);
					const sample = { ordinal, wall: performance.now() - wall, cpu: cpuMs() - cpu };
					let list = samples.get(name);
					if (list === undefined) samples.set(name, (list = []));
					list.push(sample);
					return result;
				};
			wrapped.issue = async (...args: unknown[]) => {
				if (role === "creator") {
					ordinal = Number(args[1]);
					if (ordinal >= CREATOR_MOVES) return 0;
				}
				return timed(`${role}.issue`, endpoint.issue as never)(...args);
			};
			wrapped.receive = timed(role === "creator" ? "creator.admit" : "writer.receive", endpoint.receive as never);
			wrapped.seal = () => {
				return Promise.reject(STOP);
			};
			return wrapped as unknown as RoleEndpoint;
		};
		const startedWall = performance.now();
		const stopped = await runLongRoom(
			{ app: "grid", host: "node", recipient: "writer", creatorLull: false, epochs: 1, moves: MOVES },
			(creator, writer) => [steps("creator", creator), steps("writer", writer)]
		).then(
			() => new Error("MB_SEAL_NOT_REACHED"),
			(error: unknown) => error
		);
		if (stopped !== STOP && (stopped as { cause?: unknown } | undefined)?.cause !== STOP)
			throw new Error(`MB_RUN_FAILED at ordinal ${ordinal}`, { cause: stopped });
		const report = Object.fromEntries(
			[...samples].map(([name, list]) => {
				const measured = list.filter((sample) => sample.ordinal >= WARMUP);
				return [
					name,
					{
						measured: measured.length,
						wallMs: dist(measured.map((sample) => sample.wall)),
						cpuMs: dist(measured.map((sample) => sample.cpu)),
						// Depth curve: per 16 ordinals (per-move work must not grow with epoch history).
						byDepth: Array.from({ length: Math.ceil(MOVES / 16) }, (_, index) => {
							const part = list.filter((sample) => Math.floor(sample.ordinal / 16) === index);
							return {
								from: index * 16,
								wallP50: dist(part.map((sample) => sample.wall)).p50,
								cpuMean: dist(part.map((sample) => sample.cpu)).mean,
							};
						}),
					},
				];
			})
		);
		const line = {
			side: "golden",
			node: process.version,
			moves: MOVES,
			warmup: WARMUP,
			creatorMoves: CREATOR_MOVES,
			totalWallMs: performance.now() - startedWall,
			steps: report,
		};
		console.info(`MB_GOLDEN_HARNESS ${JSON.stringify(line)}`);
		if (env.MB_OUT !== undefined) writeFileSync(env.MB_OUT, JSON.stringify(line, null, 2));
	},
	900_000
);
