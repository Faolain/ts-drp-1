/* eslint-disable @typescript-eslint/explicit-function-return-type -- Native probe inference. */
// Part 3 of the creator close crash suite (tests/fixtures/creator-close-crash-recovery/native.ts): SIGKILL cases 13-18.
import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";

import { CASES, INNER, INNER_TEST_FILE } from "./fixtures/creator-close-crash-recovery/native.js";

it.skipIf(INNER).each(CASES.slice(13, 19))(
	"SIGKILL right after the creator's %s commit (after %i warm seals)%s recovers and the room continues",
	async (edge, warm, offered) => {
		const directory = mkdtempSync(
			join(tmpdir(), `creator-close-crash-${edge}-w${warm}${offered === "" ? "" : "-offer"}-`)
		);
		const file = INNER_TEST_FILE;
		const fork = (mode: "mutate" | "recover") =>
			new Promise<{ status: number | null; stdout: string; stderr: string }>((resolve, reject) => {
				// Asynchronous child: a synchronous spawn starves this worker's RPC for minutes.
				const child = spawn("npx", ["vitest", "run", file, "--no-file-parallelism", "--coverage.enabled=false"], {
					cwd: join(fileURLToPath(new URL(".", import.meta.url)), ".."),
					timeout: 900_000,
					env: {
						...process.env,
						RUN_CREATOR_CLOSE_CRASH: "1",
						CREATOR_CLOSE_CRASH_DIRECTORY: directory,
						CREATOR_CLOSE_CRASH_EDGE: edge,
						CREATOR_CLOSE_CRASH_WARM: String(warm),
						CREATOR_CLOSE_CRASH_OFFER: offered === "" ? "0" : "1",
						CREATOR_CLOSE_CRASH_MODE: mode,
					},
				});
				let stdout = "",
					stderr = "";
				child.stdout.on("data", (chunk: Buffer) => {
					stdout += String(chunk);
				});
				child.stderr.on("data", (chunk: Buffer) => {
					stderr += String(chunk);
				});
				child.on("error", reject);
				child.on("close", (status) => resolve({ status, stdout, stderr }));
			});
		const keep = process.env.CREATOR_CLOSE_CRASH_KEEP === "1";
		try {
			const mutate = await fork("mutate");
			expect(existsSync(join(directory, "death.json")), mutate.stdout + mutate.stderr).toBe(true);
			const death = JSON.parse(readFileSync(join(directory, "death.json"), "utf8")) as { signal: string; edge: string };
			expect(death).toMatchObject({ signal: "SIGKILL", edge });
			expect(mutate.status, "the mutate fork died; vitest reports the lost worker").not.toBe(0);
			const recover = await fork("recover");
			if (keep) writeFileSync(join(directory, "recover.log"), recover.stdout + recover.stderr);
			expect(recover.status, recover.stdout + recover.stderr).toBe(0);
			const recovered = JSON.parse(readFileSync(join(directory, "recovered.json"), "utf8")) as Record<string, unknown>;
			expect(recovered).toMatchObject({ edge });
			console.info(`CREATOR_CLOSE_CRASH ${JSON.stringify(recovered)}`);
		} finally {
			if (keep) console.info(`CREATOR_CLOSE_CRASH_DIRECTORY ${edge} ${directory}`);
			else rmSync(directory, { recursive: true, force: true });
		}
	},
	1_900_000
);
