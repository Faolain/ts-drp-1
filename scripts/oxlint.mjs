// Rapid feedback on tracked sources. ESLint still enforces the full policy, including
// typed rules, formatting, import resolution, JSDoc and manifest-bound reducers.
// The blueprint override recognizes reducer names. Only ESLint checks actual manifest bindings.
// Four checks run only on JS here because the linters disagree on TS casts in optional chains,
// interface parameters, delayed assignment (prefer-const), and duplicate type or subpath imports.
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { resolve } from "node:path";

const root = resolve(import.meta.dirname, "..");
const tracked = execFileSync("git", ["ls-files", "-z", "--", ...process.argv.slice(2)], {
	cwd: root,
	encoding: "utf8",
	maxBuffer: 32 * 1024 * 1024,
});
const files = tracked.split("\0").filter((file) => /\.[cm]?[jt]sx?$/.test(file) && existsSync(resolve(root, file)));

// An empty argument list would scan the entire checkout, including scratch work.
if (!files.length) throw new Error("No tracked JavaScript or TypeScript sources matched.");
const result = spawnSync(process.execPath, ["node_modules/oxlint/bin/oxlint", "--", ...files], {
	cwd: root,
	stdio: "inherit",
});
if (result.error) throw result.error;
process.exitCode = result.status ?? 2;
