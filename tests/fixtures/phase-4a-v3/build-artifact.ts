import { transformSync } from "esbuild";
import { readFileSync } from "node:fs";

import contract from "./blueprint-fold-contract.json" with { type: "json" };

/**
 * Compile the standalone reducer module for runtime admission. The package pins
 * the digest independently, so a change in emitted bytes must be reviewed.
 * @returns Exact JavaScript module bytes.
 */
export function buildArtifact(): Uint8Array {
	const source = readFileSync(new URL(contract.files.source, import.meta.url), "utf8");
	const { code } = transformSync(source, { loader: "ts", target: "es2024", legalComments: "none" });
	return new TextEncoder().encode(code);
}
