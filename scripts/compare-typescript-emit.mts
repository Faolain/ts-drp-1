#!/usr/bin/env node
// Compare compiler output before package-specific bundling. Entry file equality
// alone cannot establish API compatibility, so also report transitive changes.
// Usage: node scripts/compare-typescript-emit.mts [--all] [--strict-js] [package...]
import { nativeCompiler } from "drp-native-compiler";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const DEFAULT_PACKAGES = ["canonical", "errors", "types", "utils", "node"] as const;
const EMITTED_FILE_PATTERN = /\.(d\.[cm]?ts|[cm]?js)$/;
const DECLARATION_FILE_PATTERN = /\.d\.[cm]?ts$/;
const JS_FILE_PATTERN = /\.(c?js)$/;
const MJS_FILE_PATTERN = /\.mjs$/;

const root = fileURLToPath(new URL("../", import.meta.url));

interface CliOptions {
	readonly all: boolean;
	readonly help: boolean;
	readonly packages: readonly string[];
	readonly strictJs: boolean;
}

interface PackageManifest {
	readonly types?: unknown;
	readonly exports?: unknown;
}

function parseArgs(argv: readonly string[]): CliOptions {
	let all = false;
	let help = false;
	let strictJs = false;
	const packages: string[] = [];
	for (const arg of argv) {
		if (arg === "--all") all = true;
		else if (arg === "--strict-js") strictJs = true;
		else if (arg === "--help" || arg === "-h") help = true;
		else if (arg.startsWith("-")) throw new Error(`Unknown option: ${arg}`);
		else packages.push(arg);
	}
	if (all && packages.length > 0) throw new Error("--all cannot be combined with explicit package names.");
	return { all, help, packages, strictJs };
}

function discoverBuildablePackages(): readonly string[] {
	const packagesDir = path.join(root, "packages");
	return readdirSync(packagesDir, { withFileTypes: true })
		.filter((entry) => entry.isDirectory() && existsSync(path.join(packagesDir, entry.name, "tsconfig.build.json")))
		.map((entry) => entry.name)
		.sort();
}

function collectExportTypes(value: unknown, output: Set<string>): void {
	if (typeof value !== "object" || value === null) return;
	for (const [key, entry] of Object.entries(value)) {
		if (key === "types" && typeof entry === "string") output.add(entry);
		else if (typeof entry === "object" && entry !== null) collectExportTypes(entry, output);
	}
}

function collectTypeEntries(manifest: PackageManifest): Set<string> {
	const raw = new Set<string>();
	if (typeof manifest.types === "string") raw.add(manifest.types);
	collectExportTypes(manifest.exports, raw);
	return new Set([...raw].map((file) => path.relative("dist", file).split("\\").join("/")));
}

function emit(
	temp: string,
	pkg: string,
	compiler: "typescript" | "@typescript/native"
): { readonly files: Map<string, Buffer>; readonly ok: boolean } {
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
	const ok = result.status === 0;
	if (!ok) {
		console.error(`${pkg} failed with ${compiler}`);
		process.exitCode = 1;
	}
	const files = new Map(
		readdirSync(out, { recursive: true, encoding: "utf8" })
			.map((file) => file.split("\\").join("/"))
			.filter((file) => EMITTED_FILE_PATTERN.test(file))
			.map((file) => [file, readFileSync(path.join(out, file))])
	);
	return { files, ok };
}

const options = parseArgs(process.argv.slice(2));
if (options.help) {
	console.log(
		"Usage: node scripts/compare-typescript-emit.mts [--all] [--strict-js] [package...]\n" +
			"  --all         Compare every buildable package in packages/ (those with tsconfig.build.json)\n" +
			"  --strict-js   Exit non-zero if any emitted .js/.mjs/.cjs file differs\n" +
			`  [package...]  Compare specific packages (default: ${DEFAULT_PACKAGES.join(", ")})`
	);
	process.exit(0);
}

const targets = options.all
	? discoverBuildablePackages()
	: options.packages.length > 0
		? options.packages
		: DEFAULT_PACKAGES;

for (const pkg of targets) {
	const tsconfig = path.join(root, "packages", pkg, "tsconfig.build.json");
	if (!existsSync(tsconfig)) throw new Error(`Package '${pkg}' has no tsconfig.build.json (${tsconfig}).`);
}

const temp = mkdtempSync(path.join(tmpdir(), "drp-emit-"));
const summary = {
	packagesChecked: 0,
	compilerFailures: 0,
	entryCount: 0,
	dtsCount: 0,
	jsCount: 0,
	mjsCount: 0,
	publicChanges: 0,
	declarationChanges: 0,
	jsChanges: 0,
	mjsChanges: 0,
	strictJs: options.strictJs,
};

try {
	for (const pkg of targets) {
		const manifest = JSON.parse(
			readFileSync(path.join(root, "packages", pkg, "package.json"), "utf8")
		) as PackageManifest;
		const entries = collectTypeEntries(manifest);
		const legacy = emit(temp, pkg, "typescript");
		const native = emit(temp, pkg, "@typescript/native");
		if (!legacy.ok) summary.compilerFailures += 1;
		if (!native.ok) summary.compilerFailures += 1;
		const files = new Set([...legacy.files.keys(), ...native.files.keys(), ...entries]);
		const fileList = [...files];
		const changed = fileList.filter((file) => {
			const candidate = native.files.get(file);
			return candidate === undefined || !legacy.files.get(file)?.equals(candidate);
		});
		const publicChanges = changed.filter((file) => entries.has(file));
		const declarationCount = fileList.filter((file) => DECLARATION_FILE_PATTERN.test(file)).length;
		const declarationChanges = changed.filter((file) => DECLARATION_FILE_PATTERN.test(file));
		const jsCount = fileList.filter((file) => JS_FILE_PATTERN.test(file)).length;
		const mjsCount = fileList.filter((file) => MJS_FILE_PATTERN.test(file)).length;
		const jsChanges = changed.filter((file) => JS_FILE_PATTERN.test(file)).length;
		const mjsChanges = changed.filter((file) => MJS_FILE_PATTERN.test(file)).length;
		if (publicChanges.length > 0) process.exitCode = 1;
		if (options.strictJs && (jsChanges > 0 || mjsChanges > 0)) process.exitCode = 1;
		summary.packagesChecked += 1;
		summary.entryCount += entries.size;
		summary.dtsCount += declarationCount;
		summary.jsCount += jsCount;
		summary.mjsCount += mjsCount;
		summary.publicChanges += publicChanges.length;
		summary.declarationChanges += declarationChanges.length;
		summary.jsChanges += jsChanges;
		summary.mjsChanges += mjsChanges;
		console.log(pkg, {
			entryCount: entries.size,
			publicChanges,
			declarationCount,
			declarationChanges,
			jsCount,
			mjsCount,
			jsChanges,
			mjsChanges,
		});
	}
	console.log("summary", summary);
} finally {
	rmSync(temp, { recursive: true, force: true });
}
