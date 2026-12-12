import { execFile } from "node:child_process";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { promisify } from "node:util";
import { beforeAll, vi } from "vitest";

/**
 * Use an explicit evidence run's paired directories or build the same instrumented
 * children from this checkout inside the suite's own temporary directory.
 * @param directory - Per-suite temporary directory, removed by the suite.
 * @param fixture - Directory containing the existing fixture builder.
 * @param prefix - Environment prefix for external evidence collection.
 * @param entries - Child programs to bundle.
 * @returns The frozen or locally built artifact and evidence paths.
 */
export function nativeArtifacts(
	directory: string,
	fixture: string,
	prefix: string,
	...entries: string[]
): { bundles: string; raw: string } {
	const artifacts = process.env[prefix + "_ARTIFACTS"];
	const evidence = process.env[prefix + "_EVIDENCE"];
	if (Boolean(artifacts) !== Boolean(evidence)) throw new Error(prefix + "_ARTIFACTS_AND_EVIDENCE_REQUIRED");
	const bundles = artifacts || join(directory, "artifacts");
	const raw = evidence || join(directory, "evidence");
	mkdirSync(raw, { recursive: true });
	// Match the dedicated native fixture configs, including the multi-process setup cases.
	vi.setConfig({ testTimeout: 90_000 });
	if (!artifacts)
		beforeAll(async () => {
			await promisify(execFile)(
				process.execPath,
				["--import", "tsx", "tests/fixtures/" + fixture + "/build.ts", bundles, ...entries],
				{ timeout: 90_000 }
			);
		}, 100_000);
	return { bundles, raw };
}
