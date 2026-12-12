import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

/**
 * Hash compiler evidence.
 * @param bytes - File bytes or decoded source.
 * @returns Hexadecimal SHA-256 digest.
 */
export const sha = (bytes: Buffer | string): string => crypto.createHash("sha256").update(bytes).digest("hex");
/**
 * Normalize compiler options across checkouts.
 * @param value - Options to compare.
 * @param root - Absolute checkout path.
 * @returns A copy with a stable root marker.
 */
export const normalize = (value: unknown, root: string): unknown =>
	JSON.parse(JSON.stringify(value).replaceAll(root, "<checkout>"));
/**
 * Resolve a package export for the selected compiler roots.
 * @param value - Package export entry.
 * @returns Its declaration path, when available.
 */
export function typeEntry(value: unknown): string | undefined {
	if (typeof value === "string") return value;
	if (!value || typeof value !== "object") return undefined;
	if ("types" in value && typeof value.types === "string") return value.types;
	return (
		typeEntry("import" in value ? value.import : undefined) ?? typeEntry("default" in value ? value.default : undefined)
	);
}
/**
 * Record Vite temporary bundles before and after loading its config.
 * @param root - Absolute checkout path.
 * @returns File digests keyed by path.
 */
export const transientBundles = (root: string): Record<string, string> =>
	Object.fromEntries(
		[root, path.join(root, "node_modules/.vite-temp")]
			.flatMap((directory) => {
				if (!fs.existsSync(directory)) return [];
				return fs
					.readdirSync(directory)
					.filter((name) => /^vite\.config\.mts\.timestamp-[0-9]+-[a-f0-9]+\.mjs$/u.test(name))
					.flatMap((name) => {
						const file = path.join(directory, name);
						try {
							return [[file, sha(fs.readFileSync(file))]];
						} catch (error) {
							if (error instanceof Error && "code" in error && error.code === "ENOENT") return [];
							throw error;
						}
					});
			})
			.sort(([left], [right]) => left.localeCompare(right))
	);
/**
 * Compare diagnostics across source edits.
 * @param items - Collected compiler diagnostics.
 * @returns Sorted identities with line and column removed.
 */
export const diagnosticIdentities = (items: Record<string, unknown>[]): string[] =>
	items.map(({ line: _line, column: _column, ...identity }) => JSON.stringify(identity)).sort();
