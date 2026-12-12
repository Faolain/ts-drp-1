import { openTrustedBlueprintCatalogBytes } from "@ts-drp/blueprint-catalog/bytes";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterAll, describe, expect, it } from "vitest";

import { requiredValue } from "./fixtures/required-value.js";
import { readTrustedBlueprintCatalog as readReleasedCatalog } from "../packages/blueprint-catalog/fixtures/released-catalog-validation.js";
import { buildBlueprint } from "../packages/blueprint-toolchain/src/index.js";

// Row 183, owner decision #32, "no broken states" condition 1: the blueprint toolchain now takes the runtime profile
// from each artifact's authoring source instead of a hardcoded string. Every artifact the repository pins must still
// build byte for byte through it: the artifact module, the lint evidence and the canonical package (the receipt is a
// conformance run's record, not a build output). A pinned artifact is any embedded catalog material asset or any
// committed toolchain output; each authoring source in the tree is rebuilt and matched against them by bytes.

const ROOT = resolve(import.meta.dirname, "..");
const AUTHORING = [
	"examples/chat/blueprint",
	"examples/chat/capacity-blueprint",
	"examples/chat/window-blueprint",
	"examples/chat/shares-blueprint",
	"examples/chat/shares-v6-blueprint",
	"examples/grid/blueprint",
	"examples/v3-chat/blueprint",
	"packages/blueprints/blueprint/canvas",
	"tests/fixtures/r11-native-games/chess",
	"tests/fixtures/r11-native-games/fps",
	"tests/fixtures/track-p2-a/forward-counter",
	"tests/fixtures/track-p2-e/message-register",
] as const;
const MATERIALS = [
	"examples/chat/src/chat-catalog-material.json",
	"examples/chat/src/chat-window-catalog-material.json",
	"examples/chat/src/chat-shares-catalog-material.json",
	"examples/chat/src/chat-shared-catalog-material.json",
	"examples/grid/src/zone-catalog-material.json",
	"examples/grid/src/zone-catalog-predecessor-material.json",
	"examples/v3-chat/src/catalog-material.json",
	"packages/node/src/applications/canvas-catalog-material.json",
	"tests/fixtures/r11-native-games/chess-catalog-material.json",
	"tests/fixtures/r11-native-games/fps-catalog-material.json",
] as const;
/** Committed toolchain outputs outside catalog materials, by kind. */
const COMMITTED: Readonly<Record<string, readonly string[]>> = {
	"artifact.mjs": [
		"examples/grid/src/zone-state-artifact.mjs",
		"examples/grid/src/zone-state-predecessor-artifact.mjs",
		"packages/blueprints/src/v3-canvas-artifact.mjs",
		"tests/fixtures/track-p2-a/forward-counter/artifact.mjs",
		"tests/fixtures/track-p2-e/message-register/artifact.mjs",
	],
	// tests/fixtures/track-p2-e/message-register/lint.bin is not listed: it records the lint plugin's source hash
	// of its day (eslint-plugin-ts-drp has changed since; already so before this change), so it is no rebuild pin.
	"package.bin": ["tests/fixtures/track-p2-e/message-register/package.bin"],
};
/**
 * Pinned packages whose authoring source is in no commit of the repository: only the built outputs were committed
 * (examples/grid's predecessor zone artifact `v3-zone.v2`, in ea4eb1582). They cannot be rebuilt; instead each must
 * still open, byte for byte, under both the released catalog validator and this one.
 */
const NO_SOURCE = ["examples/grid/src/zone-catalog-predecessor-material.json"] as const;
const KINDS = ["artifact.mjs", "lint.bin", "package.bin"] as const;
type Kind = (typeof KINDS)[number];

const hex = (bytes: Uint8Array): string => Buffer.from(bytes).toString("hex");
/**
 * Catalog materials hold their bytes as lowercase hex (Grid, Canvas, v3-chat) or base64 (shipping Chat).
 * @param value - Hex or base64 material text.
 * @returns The bytes.
 */
const materialBytes = (value: string): Uint8Array =>
	Uint8Array.from(/^(?:[0-9a-f]{2})*$/u.test(value) ? Buffer.from(value, "hex") : Buffer.from(value, "base64"));
const scratch = mkdtempSync(join(tmpdir(), "blueprint-runtime-profile-rebuild-"));
afterAll(() => rmSync(scratch, { force: true, recursive: true }));

/** Every pinned output, keyed by its kind, mapped to where it is pinned. */
function pinned(): Map<Kind, Map<string, string>> {
	const pins = new Map<Kind, Map<string, string>>(KINDS.map((kind) => [kind, new Map()]));
	for (const path of MATERIALS) {
		const material = JSON.parse(readFileSync(join(ROOT, path), "utf8")) as { assets: Record<string, string> };
		for (const [name, value] of Object.entries(material.assets)) {
			const kind = KINDS.find((candidate) => name.endsWith(`.${candidate}`));
			if (kind !== undefined) requiredValue(pins.get(kind)).set(hex(materialBytes(value)), `${path}#${name}`);
		}
	}
	for (const kind of KINDS)
		for (const path of COMMITTED[kind] ?? [])
			requiredValue(pins.get(kind)).set(hex(readFileSync(join(ROOT, path))), path);
	return pins;
}

let builds = 0;
async function rebuild(directory: string): Promise<Record<Kind, Uint8Array>> {
	// The toolchain reads an authoring directory holding exactly its two sources.
	const name = `${++builds}-${directory.replaceAll("/", "_")}`;
	const source = join(scratch, `${name}-src`);
	mkdirSync(source);
	for (const name of ["blueprint.json", "blueprint.ts"]) copyFileSync(join(ROOT, directory, name), join(source, name));
	const out = join(scratch, `${name}-out`);
	await buildBlueprint(source, out);
	return Object.fromEntries(KINDS.map((kind) => [kind, readFileSync(join(out, kind))])) as Record<Kind, Uint8Array>;
}

describe("the parameterized blueprint toolchain (row 183, owner decision #32)", () => {
	it("rebuilds every pinned artifact byte for byte, and every pinned package has its source in the tree", async () => {
		const pins = pinned();
		const matchedPackages = new Set<string>();
		const report: Record<string, Record<Kind, string>> = {};
		for (const directory of AUTHORING) {
			const built = await rebuild(directory);
			const where = Object.fromEntries(
				KINDS.map((kind) => [kind, requiredValue(pins.get(kind)).get(hex(built[kind])) ?? "UNPINNED"])
			) as Record<Kind, string>;
			report[directory] = where;
			// A source whose package is pinned must reproduce its pinned module and lint evidence too.
			if (where["package.bin"] !== "UNPINNED") {
				matchedPackages.add(hex(built["package.bin"]));
				expect(where["artifact.mjs"], `${directory}: artifact module`).not.toBe("UNPINNED");
				// A catalog pins the lint evidence beside the package; it must be reproduced too.
				if (where["package.bin"].includes("#"))
					expect(where["lint.bin"], `${directory}: lint evidence`).not.toBe("UNPINNED");
			}
		}
		console.info(`REBUILD_REPORT ${JSON.stringify(report)}`);
		const unmatched = [...requiredValue(pins.get("package.bin"))].filter(
			([bytes, where]) => !matchedPackages.has(bytes) && !NO_SOURCE.some((path) => where.startsWith(`${path}#`))
		);
		expect(
			unmatched.map(([, where]) => where),
			"pinned packages that no authoring source rebuilds"
		).toEqual([]);
	}, 300_000);

	it("a pinned package without a source still opens under the released and the current catalog validator", () => {
		for (const path of NO_SOURCE) {
			const material = JSON.parse(readFileSync(join(ROOT, path), "utf8")) as {
				catalogBytes: string;
				assets: Record<string, string>;
			};
			const files = new Map<string, Uint8Array>([
				["catalog.bin", materialBytes(material.catalogBytes)],
				...Object.entries(material.assets).map(([name, value]) => [name, materialBytes(value)] as const),
			]);
			const released = readReleasedCatalog((name: string) => requiredValue(files.get(name)));
			const current = openTrustedBlueprintCatalogBytes({
				catalogBytes: requiredValue(files.get("catalog.bin")),
				assets: Object.fromEntries([...files].filter(([name]) => name !== "catalog.bin")),
			});
			expect(current.blueprintDigests).toEqual(released.blueprintDigests);
			for (const digest of current.blueprintDigests) {
				expect(current.resolve(digest).runtimeProfile).toBe("ecmascript-2024-sync-v1");
				expect(hex(current.resolve(digest).canonicalBlueprintPackageBytes)).toBe(
					hex(released.resolve(digest).canonicalBlueprintPackageBytes)
				);
			}
		}
	});

	it("builds the shared-state profile only where the source declares it", async () => {
		const shared = JSON.parse(readFileSync(join(ROOT, "examples/chat/shares-v6-blueprint/blueprint.json"), "utf8"));
		const plain = JSON.parse(readFileSync(join(ROOT, "examples/chat/shares-blueprint/blueprint.json"), "utf8"));
		expect(shared.runtimeProfile).toBe("ecmascript-2024-sync-shared-state-v1");
		expect(plain.runtimeProfile).toBe("ecmascript-2024-sync-v1");
		const v6 = await rebuild("examples/chat/shares-v6-blueprint");
		expect(Buffer.from(v6["artifact.mjs"]).toString("utf8")).toContain("ecmascript-2024-sync-shared-state-v1");
		expect(Buffer.from(v6["package.bin"]).includes(Buffer.from("ecmascript-2024-sync-shared-state-v1"))).toBe(true);
		// An unknown profile is refused before anything is built.
		const bogus = join(scratch, "bogus-src");
		mkdirSync(bogus);
		copyFileSync(join(ROOT, "examples/chat/shares-blueprint/blueprint.ts"), join(bogus, "blueprint.ts"));
		const text = readFileSync(join(ROOT, "examples/chat/shares-blueprint/blueprint.json"), "utf8").replace(
			'"runtimeProfile": "ecmascript-2024-sync-v1"',
			'"runtimeProfile": "ecmascript-2024-sync-v2"'
		);
		writeFileSync(join(bogus, "blueprint.json"), text);
		await expect(buildBlueprint(bogus, join(scratch, "bogus-out"))).rejects.toThrow(/runtimeProfile/u);
	}, 120_000);
});
