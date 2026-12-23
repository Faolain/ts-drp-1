import { openTrustedBlueprintCatalogBytes } from "@ts-drp/blueprint-catalog/bytes";
import { decodeCanonical, encodeCanonical } from "@ts-drp/canonical";
import { createHash } from "node:crypto";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { runInNewContext } from "node:vm";
import { afterAll, describe, expect, it } from "vitest";

import { releasedBlueprintSource } from "./fixtures/released-blueprint-source.js";
import { requiredValue } from "./fixtures/required-value.js";
import { expectMatchingArtifact } from "./fixtures/typed-blueprint-artifact.js";
import { readTrustedBlueprintCatalog as readReleasedCatalog } from "../packages/blueprint-catalog/fixtures/released-catalog-validation.js";
import { buildBlueprint } from "../packages/blueprint-toolchain/src/index.js";

// Row 183, owner decision #32, "no broken states" condition 1: the blueprint toolchain now takes the runtime profile
// from each artifact's authoring source instead of a hardcoded string. Every artifact the repository pins must still
// retain its exact artifact and package. New lint evidence must match the released record with only the
// parser and contract identity updated by the publisher migration (the receipt is a
// conformance run's record, not a build output). A pinned artifact is any embedded catalog material asset or any
// committed toolchain output; each authoring source in the tree is rebuilt and matched against them by bytes.

const ROOT = resolve(import.meta.dirname, "..");
const AUTHORING = [
	"examples/chat/blueprint",
	"examples/chat/capacity-blueprint",
	"examples/chat/window-blueprint",
	"examples/chat/shares-blueprint",
	"examples/chat/shares-v6-blueprint",
	"examples/chat/shares-v7-blueprint",
	"examples/grid/blueprint",
	"examples/grid/spatial-blueprint",
	"examples/richtext-editor/blueprint",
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
	"examples/chat/src/chat-v7-catalog-material.json",
	"examples/grid/src/zone-catalog-material.json",
	"examples/grid/src/zone-catalog-predecessor-material.json",
	"examples/grid/src/zone-spatial-catalog.json",
	"examples/richtext-editor/src/richtext-catalog-material.json",
	"examples/v3-chat/src/catalog-material.json",
	"packages/node/src/applications/canvas-catalog-material.json",
	"tests/fixtures/r11-native-games/chess-catalog-material.json",
	"tests/fixtures/r11-native-games/fps-catalog-material.json",
] as const;
/** Committed toolchain outputs outside catalog materials, by kind. */
const COMMITTED: Readonly<Record<string, readonly string[]>> = {
	"artifact.mjs": [
		"tests/fixtures/track-p2-a/forward-counter/artifact.mjs",
		"tests/fixtures/track-p2-e/message-register/artifact.mjs",
	],
	"lint.bin": ["tests/fixtures/track-p2-e/message-register/lint.bin"],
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

// Never rewrite a released catalog or pass this derived expectation to a runtime validator.
// The current toolchain must independently produce every byte, including all source and rule hashes.
function expectedLintAfterUpgrade(bytes: Uint8Array): Uint8Array {
	const evidence = decodeCanonical(bytes) as Record<string, unknown>;
	const hash = (version: number): string =>
		createHash("sha256")
			.update(readFileSync(join(ROOT, `packages/blueprint-toolchain/contracts/no-ambient-lint-v${version}.json`)))
			.digest("hex");
	expect(hex(encodeCanonical(evidence))).toBe(hex(bytes));
	if (evidence.parserVersion === "8.74.0" && evidence.lintContractSha256 === hash(3)) {
		return bytes;
	}
	expect(evidence.parserVersion).toBe("8.29.0");
	expect(evidence.lintContractSha256).toBe(hash(2));
	return encodeCanonical({ ...evidence, parserVersion: "8.74.0", lintContractSha256: hash(3) });
}

/** @returns Every pinned output by kind and the location of its pin. */
function pinned(): Map<Kind, Map<string, string>> {
	const pins = new Map<Kind, Map<string, string>>(KINDS.map((kind) => [kind, new Map()]));
	for (const path of MATERIALS) {
		const material = JSON.parse(readFileSync(join(ROOT, path), "utf8")) as { assets: Record<string, string> };
		for (const [name, value] of Object.entries(material.assets)) {
			const kind = KINDS.find((candidate) => name.endsWith(`.${candidate}`));
			if (kind === undefined) continue;
			const bytes = materialBytes(value);
			requiredValue(pins.get(kind)).set(
				hex(kind === "lint.bin" ? expectedLintAfterUpgrade(bytes) : bytes),
				`${path}#${name}`
			);
		}
	}
	for (const kind of KINDS)
		for (const path of COMMITTED[kind] ?? [])
			requiredValue(pins.get(kind)).set(hex(readFileSync(join(ROOT, path))), path);
	return pins;
}

let builds = 0;
async function rebuild(directory: string, sourceOverride?: string): Promise<Record<Kind, Uint8Array>> {
	// The toolchain reads an authoring directory holding exactly its two sources.
	const name = `${++builds}-${directory.replaceAll("/", "_")}`;
	const source = join(scratch, `${name}-src`);
	mkdirSync(source);
	for (const name of ["blueprint.json", "blueprint.ts"]) copyFileSync(join(ROOT, directory, name), join(source, name));
	if (sourceOverride !== undefined) writeFileSync(join(source, "blueprint.ts"), sourceOverride);
	const out = join(scratch, `${name}-out`);
	await buildBlueprint(source, out);
	return Object.fromEntries(KINDS.map((kind) => [kind, readFileSync(join(out, kind))])) as Record<Kind, Uint8Array>;
}

describe("the parameterized blueprint toolchain (row 183, owner decision #32)", () => {
	it("rebuilds the rich-text editor artifact, package, and lint evidence byte for byte and preserves author/epoch validation", async () => {
		const directory = "examples/richtext-editor";
		const { assets } = JSON.parse(
			readFileSync(join(ROOT, directory, "src/richtext-catalog-material.json"), "utf8")
		) as { assets: Record<string, string> };
		const rebuilt = await rebuild(directory + "/blueprint");
		for (const kind of KINDS) {
			const matches = Object.entries(assets).filter(([name]) => name.endsWith(`.${kind}`));
			expect(matches).toHaveLength(1);
			expect(hex(rebuilt[kind]), `${directory}: ${kind}`).toBe(hex(materialBytes(requiredValue(matches[0])[1])));
		}
		const [entry] = Object.entries(assets).filter(([name]) => name.endsWith(".artifact.mjs"));
		const released = Buffer.from(materialBytes(requiredValue(entry)[1])).toString("utf8");
		const validator = (source: string): ((value: string, expected?: string) => boolean) => {
			const start = source.indexOf("function validHex64(");
			const end = source.indexOf("function keysSubsetOf(", start);
			expect(start).toBeGreaterThan(0);
			expect(end).toBeGreaterThan(start);
			return runInNewContext(source.slice(start, end) + "\nvalidCrdtAuthor");
		};
		const check = validator(released);
		const author = "a".repeat(64);
		for (const prefix of [author, author.toUpperCase(), author.slice(1), author + "a"]) {
			for (const suffix of [
				"",
				"\u001fe0",
				"\u001fe19",
				"\u001fe",
				"\u001fe01",
				"\u001ee1",
				"\u001fe-1",
				"\u001fe2\n",
				"e0",
			]) {
				for (const expected of [undefined, author, "b".repeat(64)]) {
					const valid =
						prefix === author &&
						(suffix === "" || suffix === "\u001fe0" || suffix === "\u001fe19") &&
						(expected === undefined || expected === author);
					expect(check(prefix + suffix, expected)).toBe(valid);
				}
			}
		}
	});

	it("compiles the typed host reducers to the same JavaScript as the released artifacts", () => {
		const grid = "examples/grid/src/";
		const arena = "examples/threejs-arena/src/zone-blueprint/";
		const pairs = [
			[
				"examples/grid/src/zone-catalog-material.json",
				"22dffa1aac6a1557607727d4c5ade7a6eeb9896374a719077e7498556bd10ea6",
				[grid + "zone-state-artifact.mts", arena + "zone-state-artifact.mts"],
			],
			[
				"examples/grid/src/zone-catalog-predecessor-material.json",
				"8134d30e8769f21f65ce34efc008a44fc72e9f60e4d729eee2ca0286f1e60fc2",
				[grid + "zone-state-predecessor-artifact.mts", arena + "zone-state-predecessor-artifact.mts"],
			],
			[
				"packages/node/src/applications/canvas-catalog-material.json",
				"15b394df38bf9f2716cca37859d732b565f7310067e86ff59b1716f9881c0ad0",
				["packages/blueprints/src/v3-canvas-artifact.mts"],
			],
		] as const;
		for (const [catalogPath, sha256, modules] of pairs) {
			const { assets } = JSON.parse(readFileSync(join(ROOT, catalogPath), "utf8")) as {
				assets: Record<string, string>;
			};
			const artifacts = Object.entries(assets).filter(([name]) => name.endsWith(".artifact.mjs"));
			expect(artifacts).toHaveLength(1);
			const bytes = materialBytes(requiredValue(artifacts[0])[1]);
			expect(createHash("sha256").update(bytes).digest("hex")).toBe(sha256);
			for (const path of modules) expectMatchingArtifact(join(ROOT, path), bytes);
		}
	});

	it("rebuilds pinned modules and packages byte for byte and verifies the new lint evidence", async () => {
		const pins = pinned();
		const matchedPackages = new Set<string>();
		const report: Record<string, Record<Kind, string>> = {};
		for (const directory of AUTHORING) {
			const current = await rebuild(directory);
			// Released lint evidence commits to the exact pre-annotation source bytes.
			// Both versions must pass the toolchain and emit the same pinned executable and package.
			const original = releasedBlueprintSource(directory, readFileSync(join(ROOT, directory, "blueprint.ts"), "utf8"));
			const built = original === undefined ? current : await rebuild(directory, original);
			if (original !== undefined) {
				for (const kind of ["artifact.mjs", "package.bin"] as const)
					expect(hex(current[kind]), directory).toBe(hex(built[kind]));
			}
			const where = Object.fromEntries(
				KINDS.map((kind) => [kind, requiredValue(pins.get(kind)).get(hex(built[kind])) ?? "UNPINNED"])
			) as Record<Kind, string>;
			report[directory] = where;
			// A source whose package is pinned must reproduce its pinned module and lint evidence too.
			if (where["package.bin"] !== "UNPINNED") {
				matchedPackages.add(hex(built["package.bin"]));
				expect(where["artifact.mjs"], `${directory}: artifact module`).not.toBe("UNPINNED");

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

	it("all released catalogs open and the source-less predecessor still matches the released validator", () => {
		for (const path of MATERIALS) {
			const material = JSON.parse(readFileSync(join(ROOT, path), "utf8")) as {
				catalogBytes: string;
				assets: Record<string, string>;
			};
			const files = new Map<string, Uint8Array>([
				["catalog.bin", materialBytes(material.catalogBytes)],
				...Object.entries(material.assets).map(([name, value]) => [name, materialBytes(value)] as const),
			]);
			const current = openTrustedBlueprintCatalogBytes({
				catalogBytes: requiredValue(files.get("catalog.bin")),
				assets: Object.fromEntries([...files].filter(([name]) => name !== "catalog.bin")),
			});
			expect(current.blueprintDigests.length).toBeGreaterThan(0);
			if (!NO_SOURCE.some((file) => file === path)) continue;
			const released = readReleasedCatalog((name: string) => requiredValue(files.get(name)));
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
