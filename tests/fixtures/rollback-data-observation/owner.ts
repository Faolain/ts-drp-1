import type { Plugin } from "esbuild";
import { existsSync } from "node:fs";
import { join, resolve } from "node:path";

/**
 * Route the private observer through the same built dependency graph as each
 * SQLite owner. A second copy of the node package splits capability identities.
 * @param root - Workspace root.
 * @returns An esbuild plugin for the native rollback fixtures.
 */
export function rollbackOwner(root: string): Plugin {
	const src = join(root, "packages/node/src");
	const dist = join(root, "packages/node/dist/src");
	const owner = join(src, "internal/creator-closed-rollback-data.ts");
	return {
		name: "one-rollback-owner",
		setup(context): void {
			context.onResolve({ filter: /^\..*\.js$/ }, (args) => {
				// Each fixture declares its own observer surface and missing-API sentinel.
				if (
					args.path === "./under-test.js" &&
					[
						join(root, "tests/fixtures/rollback-data-observation"),
						join(root, "tests/fixtures/rollback-same-u"),
					].includes(args.resolveDir)
				) {
					return { path: existsSync(owner) ? owner : join(args.resolveDir, "missing-api.ts") };
				}
				const file = resolve(args.resolveDir, args.path).replace(src + "/", dist + "/");
				if (!file.startsWith(dist + "/")) return;
				if (file === join(dist, "internal/creator-closed-rollback-data.js") && existsSync(owner))
					return { path: owner };
				return { path: file };
			});
		},
	};
}
