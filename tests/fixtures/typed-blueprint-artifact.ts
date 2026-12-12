import { transformSync } from "esbuild";
import { readFileSync } from "node:fs";
import { expect } from "vitest";

/**
 * Compare the complete modules, including the reducer export table. Compile both
 * sides with tree shaking disabled so unreferenced helpers are checked too.
 * @param source - Typed host module.
 * @param artifact - Original catalog bytes, authenticated by the caller.
 */
export function expectMatchingArtifact(source: string | URL, artifact: Uint8Array): void {
	const options = {
		target: "es2024",
		format: "esm",
		charset: "ascii",
		platform: "neutral",
		treeShaking: false,
		minifyWhitespace: true,
		// Canonicalize quoted and unquoted reducer property keys.
		minifySyntax: true,
	} as const;
	const typed = transformSync(readFileSync(source), { ...options, loader: "ts" });
	const released = transformSync(artifact, { ...options, loader: "js" });
	expect(typed.warnings).toEqual([]);
	expect(typed.code, String(source)).toBe(released.code);
}
