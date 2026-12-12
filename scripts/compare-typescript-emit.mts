#!/usr/bin/env node
// Compare compiler output before package-specific bundling. Entry file equality
// alone cannot establish API compatibility, so also report transitive changes.
import { nativeCompiler } from "drp-native-compiler";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../", import.meta.url));
const temp = mkdtempSync(path.join(tmpdir(), "drp-emit-"));

function emit(pkg: string, compiler: "typescript" | "@typescript/native"): Map<string, Buffer> {
	const out = path.join(temp, pkg, compiler);
	mkdirSync(out, { recursive: true });
	const result = spawnSync(
		process.execPath,
		[
			compiler === "typescript" ? path.join(root, "node_modules", "typescript", "bin/tsc") : nativeCompiler,
			"-p",
			`packages/${pkg}/tsconfig.build.json`,
			"--outDir",
			out,
			"--tsBuildInfoFile",
			path.join(out, "build.tsbuildinfo"),
			"--pretty",
			"false",
		],
		{ cwd: root, stdio: "inherit" }
	);
	if (result.error) throw result.error;
	if (result.status !== 0) {
		console.error(`${pkg} failed with ${compiler}`);
		process.exitCode = 1;
	}
	return new Map(
		readdirSync(out, { recursive: true, encoding: "utf8" })
			.filter((file) => /\.(d\.ts|js)$/.test(file))
			.map((file) => [file, readFileSync(path.join(out, file))])
	);
}

try {
	for (const pkg of ["canonical", "errors", "types", "utils", "node"]) {
		const manifest = JSON.parse(readFileSync(path.join(root, "packages", pkg, "package.json"), "utf8")) as {
			types: string;
			exports: Record<string, { types: string }>;
		};
		const entries = new Set(
			[manifest.types, ...Object.values(manifest.exports).map((entry) => entry.types)].map((file) =>
				path.relative("dist", file)
			)
		);
		const legacy = emit(pkg, "typescript");
		const native = emit(pkg, "@typescript/native");
		const files = new Set([...legacy.keys(), ...native.keys(), ...entries]);
		const changed = [...files].filter((file) => {
			const candidate = native.get(file);
			return candidate === undefined || !legacy.get(file)?.equals(candidate);
		});
		const publicChanges = changed.filter((file) => entries.has(file));
		if (publicChanges.length) process.exitCode = 1;
		console.log(pkg, {
			entryCount: entries.size,
			publicChanges,
			declarationCount: [...files].filter((file) => file.endsWith(".d.ts")).length,
			declarationChanges: changed.filter((file) => file.endsWith(".d.ts")),
			jsChanges: changed.filter((file) => file.endsWith(".js")).length,
		});
	}
} finally {
	rmSync(temp, { recursive: true, force: true });
}
