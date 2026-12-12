import { openTrustedBlueprintCatalogBytes } from "@ts-drp/blueprint-catalog/bytes";
import { decodeCanonical, deepCloneCanonical, encodeCanonical } from "@ts-drp/canonical";
import { prepareBlueprintAdmission, prepareBlueprintRuntime, type PreparedBlueprintRuntime } from "@ts-drp/protocol-v3";
import {
	applyPreparedBlueprintOperation,
	applyPreparedBlueprintOperationShared,
	applyPreparedBlueprintOperationToCanonicalState,
} from "@ts-drp/protocol-v3/blueprint-application";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import { describe, expect, it } from "vitest";

import { requiredValue } from "./fixtures/required-value.js";

// Row 183, owner decision #32, "no broken states" condition 4: every artifact the repository ships that declares the
// shared-state runtime profile runs its own conformance cases (its authoring source's PR and nightly cases) on the
// shared path, the clone path and the canonical-bytes path, case by case from the initial state and chained in order,
// and every answer must be the same: the same state and output bytes, or the same refusal code. An artifact declaring
// the profile without an authoring source in the tree is itself a failure. CI runs this on every pull request and
// nightly (.github/workflows/blueprint-shared-state-conformance.yml).

const ROOT = resolve(import.meta.dirname, "..");
const SHARED_STATE = "ecmascript-2024-sync-shared-state-v1";
/**
 * Catalog materials hold their bytes as lowercase hex (Grid, Canvas, v3-chat) or base64 (shipping Chat).
 * @param value - Hex or base64 material text.
 * @returns The bytes.
 */
const materialBytes = (value: string): Uint8Array =>
	Uint8Array.from(/^(?:[0-9a-f]{2})*$/u.test(value) ? Buffer.from(value, "hex") : Buffer.from(value, "base64"));
const SKIP = new Set(["node_modules", "dist", ".git", ".logs", ".pnpm-store", "coverage", "_apalache-out"]);

function walk(directory: string, found: string[] = []): string[] {
	for (const name of readdirSync(directory)) {
		if (SKIP.has(name) || name.startsWith(".")) continue;
		const path = join(directory, name);
		const stat = statSync(path);
		if (stat.isDirectory()) walk(path, found);
		else if (name.endsWith(".json")) found.push(path);
	}
	return found;
}

interface Case {
	readonly id: string;
	readonly action: string;
	readonly arguments: Record<string, unknown>;
	readonly executionContext?: { readonly author: string };
}
interface Authoring {
	readonly artifactId: string;
	readonly runtimeProfile: string;
	readonly operationDiscriminator: string;
	readonly conformance: {
		readonly initialState: unknown;
		readonly prCases: readonly Case[];
		readonly nightlyAdditionalCases: readonly Case[];
	};
}

// Shipped catalogs live in examples/ and packages/; authoring sources may also be test fixtures.
const shippedRoots = ["examples", "packages"];
const files = [...shippedRoots, "tests/fixtures"].flatMap((root) => walk(join(ROOT, root)));
const sources = new Map<string, { path: string; authoring: Authoring }>();
const shipped: { path: string; digest: string; artifactId: string; material: Record<string, Uint8Array> }[] = [];
for (const path of files) {
	let value: unknown;
	try {
		value = JSON.parse(readFileSync(path, "utf8"));
	} catch {
		continue;
	}
	if (value === null || typeof value !== "object") continue;
	const record = value as Record<string, unknown>;
	if (path.endsWith("blueprint.json") && typeof record.artifactId === "string" && record.conformance !== undefined)
		sources.set(record.artifactId, { path, authoring: record as unknown as Authoring });
	if (
		shippedRoots.some((root) => relative(ROOT, path).startsWith(`${root}/`)) &&
		typeof record.catalogBytes === "string" &&
		typeof record.assets === "object" &&
		record.assets !== null
	) {
		const assets = Object.fromEntries(
			Object.entries(record.assets as Record<string, string>).map(([name, bytes]) => [name, materialBytes(bytes)])
		);
		let catalog;
		try {
			catalog = openTrustedBlueprintCatalogBytes({
				catalogBytes: materialBytes(record.catalogBytes),
				assets,
			});
		} catch (error) {
			throw new Error(`${relative(ROOT, path)}: ${(error as Error).message}`, { cause: error });
		}
		for (const digest of catalog.blueprintDigests) {
			const resolved = catalog.resolve(digest);
			if (resolved.runtimeProfile === SHARED_STATE)
				shipped.push({ path: relative(ROOT, path), digest, artifactId: resolved.artifactId, material: { ...assets } });
		}
	}
}

async function runtimeFor(entry: (typeof shipped)[number], path: string): Promise<PreparedBlueprintRuntime> {
	const record = JSON.parse(readFileSync(join(ROOT, path), "utf8")) as {
		catalogBytes: string;
		assets: Record<string, string>;
	};
	const catalog = openTrustedBlueprintCatalogBytes({
		catalogBytes: materialBytes(record.catalogBytes),
		assets: entry.material,
	});
	const resolved = catalog.resolve(entry.digest);
	return prepareBlueprintRuntime({
		preparedBlueprintAdmission: prepareBlueprintAdmission({
			canonicalBlueprintPackageBytes: resolved.canonicalBlueprintPackageBytes,
			expectedBlueprintDigest: entry.digest,
		}),
		canonicalBlueprintPackageBytes: resolved.canonicalBlueprintPackageBytes,
		expectedBlueprintDigest: entry.digest,
		exactArtifactBytes: resolved.exactArtifactBytes,
	});
}

type Answer = string;
const hex = (value: unknown): string => Buffer.from(encodeCanonical(value)).toString("hex");
function answer(run: () => { state?: unknown; exactCanonicalStateBytes?: Uint8Array; output: unknown }): {
	answer: Answer;
	next?: unknown;
} {
	try {
		const result = run();
		// The bytes path returns the bytes the clone path's state clone decodes; it is compared through that decode.
		const stateHex =
			result.exactCanonicalStateBytes !== undefined
				? hex(decodeCanonical(result.exactCanonicalStateBytes))
				: hex(result.state);
		return { answer: `${stateHex}/${hex(result.output)}`, next: result.exactCanonicalStateBytes ?? result.state };
	} catch (error) {
		return { answer: `REFUSED ${String((error as { code?: unknown }).code ?? (error as Error).name)}` };
	}
}

describe("shared-state artifacts answer their conformance cases identically on every path (row 183, condition 4)", () => {
	it("the shipped tree declares the profile somewhere (this check is not vacuous)", () => {
		expect(shipped.map(({ artifactId }) => artifactId)).toContain("v3-shipping-chat.v6");
	});

	it.each(shipped.map((entry) => [`${entry.artifactId} (${entry.path})`, entry] as const))(
		"%s",
		async (_name, entry) => {
			const source = sources.get(entry.artifactId);
			expect(source, `${entry.artifactId} has an authoring source in the tree`).toBeDefined();
			const { authoring } = requiredValue(source);
			expect(authoring.runtimeProfile).toBe(SHARED_STATE);
			const runtime = await runtimeFor(entry, entry.path);
			const cases = [...authoring.conformance.prCases, ...authoring.conformance.nightlyAdditionalCases];
			expect(cases.length).toBeGreaterThan(0);
			const operationOf = (item: Case): { [x: string]: unknown } => ({
				[authoring.operationDiscriminator]: item.action,
				...item.arguments,
			});
			const three = (
				item: Case,
				state: { shared: unknown; cloned: unknown; bytes: Uint8Array }
			): {
				shared: { answer: Answer; next?: unknown };
				cloned: { answer: Answer; next?: unknown };
				bytes: { answer: Answer; next?: unknown };
			} => {
				const common = {
					expectedBlueprintDigest: entry.digest,
					preparedBlueprintRuntime: runtime,
					operation: operationOf(item),
					...(item.executionContext === undefined ? {} : { executionContext: item.executionContext }),
				};
				return {
					shared: answer(() => applyPreparedBlueprintOperationShared({ ...common, state: state.shared })),
					cloned: answer(() => applyPreparedBlueprintOperation({ ...common, state: state.cloned })),
					bytes: answer(() =>
						applyPreparedBlueprintOperationToCanonicalState({
							...common,
							exactCanonicalStateBytes: state.bytes,
							stateLimits: { maxBytes: 268_435_456, maxDepth: 128, maxItems: 1_000_000 },
						})
					),
				};
			};
			const initial = (): { shared: unknown; cloned: unknown; bytes: Uint8Array } => ({
				shared: deepCloneCanonical(authoring.conformance.initialState),
				cloned: deepCloneCanonical(authoring.conformance.initialState),
				bytes: encodeCanonical(authoring.conformance.initialState),
			});
			// Each case from the initial state.
			for (const item of cases) {
				const result = three(item, initial());
				expect([result.shared.answer, result.bytes.answer], `${item.id} from the initial state`).toEqual([
					result.cloned.answer,
					result.cloned.answer,
				]);
			}
			// All cases chained in order, a refused case leaving the state as it was.
			let state = initial();
			for (const item of cases) {
				const result = three(item, state);
				expect([result.shared.answer, result.bytes.answer], `${item.id} chained`).toEqual([
					result.cloned.answer,
					result.cloned.answer,
				]);
				if (result.cloned.next !== undefined)
					state = {
						shared: result.shared.next,
						cloned: result.cloned.next,
						bytes: result.bytes.next as Uint8Array,
					};
			}
		}
	);
});
