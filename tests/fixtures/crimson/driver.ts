import { execFileSync } from "node:child_process";
import { resolve } from "node:path";

export const ticks = 2050;
export const width = 20;
export const tickMs = 16;

/**
 * Invoke the separately installed game verifier in its own checkout.
 * @param action - Extract or verify two-seat controls.
 * @param input - Complete interleaved inputs when verifying.
 * @returns Raw controls or the verifier report.
 */
export function crimson(action: "inputs" | "verify", input?: Buffer): Buffer {
	const root = process.env.CRIMSON_ROOT;
	if (!root) throw new Error("Set CRIMSON_ROOT to the prepared banteg/crimson checkout");
	const cwd = resolve(root);
	return execFileSync(resolve(cwd, ".venv/bin/python"), [resolve(import.meta.dirname, "replay.py"), action], {
		cwd,
		input,
	});
}

/**
 * @param values - One duration in ms per tick.
 * @returns Nearest-rank percentiles and maximum in ms.
 */
export function latency(values: number[]): { p50: number; p95: number; p99: number; max: number } {
	if (!values.length || values.some((value) => !Number.isFinite(value))) throw new Error("Incomplete latency samples");
	const sorted = values.slice().sort((a, b) => a - b);
	// A value just above a hard limit must not round down to a pass.
	const percentile = (p: number): number => sorted[Math.ceil(sorted.length * p) - 1];
	return { p50: percentile(0.5), p95: percentile(0.95), p99: percentile(0.99), max: percentile(1) };
}
