import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

const root = resolve(import.meta.dirname, "../../..");
export const watchdog = "packages/protocol-v3/formal/settlement-replacement-retirement-mutations/run-check.mjs";
export const checkerInputs = [
	"packages/protocol-v3/formal/checker-inputs.ts",
	watchdog,
	"packages/protocol-v3/formal/settlement-replacement-retirement-mutations/watchdog.ts",
];

/**
 * Read a fresh digest so edits during a run invalidate its evidence.
 * @param file - Repository-relative input path.
 * @returns Hexadecimal SHA-256 digest.
 */
export function sha(file: string): string {
	return createHash("sha256")
		.update(readFileSync(resolve(root, file)))
		.digest("hex");
}
