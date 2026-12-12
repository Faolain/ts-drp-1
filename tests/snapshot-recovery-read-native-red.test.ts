import { execFile } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { beforeAll, expect, onTestFinished, test } from "vitest";

import { type Artifact, compile } from "./fixtures/snapshot-recovery-read/build.js";
import { READ_CASES } from "./fixtures/snapshot-recovery-read/cases.js";
import type { ReadReport } from "./fixtures/snapshot-recovery-read/contract.js";

const execute = promisify(execFile);
let owner: Artifact;
let bootstrap: Artifact;
beforeAll(async () => {
	[owner, bootstrap] = await Promise.all([compile("node-owner.ts"), compile("node-child.ts")]);
});

for (const name of READ_CASES) {
	test(`native SQLite reader: ${name}`, async () => {
		const directory = mkdtempSync(join(tmpdir(), "snapshot-reader-case-"));
		onTestFinished(() => rmSync(directory, { recursive: true, force: true }));
		const primaryFilename = join(directory, "primary.sqlite");
		const child = async (phase: "setup" | "read"): Promise<{ pid: number; result: unknown }> => {
			const request = execute(process.execPath, ["--input-type=module", "--eval", bootstrap.text], {
				encoding: "utf8",
				timeout: 15000,
				maxBuffer: 4 * 1024 * 1024,
			});
			request.child.stdin?.end(JSON.stringify({ phase, name, primaryFilename, bundle: owner.text }));
			const { stdout } = await request;
			return JSON.parse(stdout) as { pid: number; result: unknown };
		};
		const setup = await child("setup");
		const recovery = await child("read");
		expect(recovery.pid).not.toBe(setup.pid);
		expect(recovery.pid).not.toBe(process.pid);
		const result = recovery.result as ReadReport;
		console.log(
			"SNAPSHOT_READER_RESULT " +
				JSON.stringify({
					name,
					setup,
					recovery,
					primaryFilename,
					directory,
					owner: { sha256: owner.sha256, inputs: owner.inputs },
					bootstrap: { sha256: bootstrap.sha256, inputs: bootstrap.inputs },
				})
		);
		expect(result.preconditions.unchanged, "genuine native preconditions reached independently").toBe(true);
		expect(result.passed, result.mask ?? result.observed.detail).toBe(true);
	}, 35000);
}
