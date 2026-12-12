import { openTrustedBlueprintCatalogBytes } from "@ts-drp/blueprint-catalog/bytes";
import { decodeCanonical, deepCloneCanonical, encodeCanonical } from "@ts-drp/canonical";
import { prepareBlueprintAdmission, prepareBlueprintRuntime, type PreparedBlueprintRuntime } from "@ts-drp/protocol-v3";
import {
	applyPreparedBlueprintOperation,
	applyPreparedBlueprintOperationShared,
	applyPreparedBlueprintOperationToCanonicalState,
} from "@ts-drp/protocol-v3/blueprint-application";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import { requiredValue } from "./fixtures/required-value.js";
import { openShippingChatCatalogs, type ShippingChatCatalog } from "../examples/chat/src/chat-catalogs.js";
import { createShippingV3ChatApplication } from "../examples/chat/src/v3-chat-application.js";
import { readTrustedBlueprintCatalog as readReleasedCatalog } from "../packages/blueprint-catalog/fixtures/released-catalog-validation.js";
import {
	adoptSharedState,
	assertPlainDataState,
	isAdoptedSharedState,
} from "../packages/protocol-v3/src/internal/shared-state.js";

// Row 183 (owner decisions #30, #32; standing rule #28): the shared-state runtime profile.
//   - An older build meets a v6 artifact only through a catalog, and refuses it there (condition 2).
//   - A blueprint that does not declare the profile runs exactly as before through the shared entry (condition 3).
//   - Adoption is the clone followed by the plain-data check, node for node and refusal for refusal.
//   - A shared-state blueprint answers every operation sequence identically on the shared, clone and bytes paths.

const ROOT = resolve(import.meta.dirname, "..");
const A = "a".repeat(64);
const B = "b".repeat(64);
const C = "c".repeat(64);
const catalogs = openShippingChatCatalogs();
type Material = { catalogBytes: string; assets: Record<string, string> };
const material = (path: string): Material => JSON.parse(readFileSync(join(ROOT, path), "utf8")) as Material;
const decode = (value: string): Uint8Array => Uint8Array.from(Buffer.from(value, "base64"));
const v6Material = material("examples/chat/src/chat-shared-catalog-material.json");
const codeOf = (run: () => unknown): string => {
	try {
		run();
	} catch (error) {
		return String((error as { code?: unknown }).code ?? (error as Error).name);
	}
	return "ACCEPTED";
};

async function runtimeOf(format: ShippingChatCatalog): Promise<PreparedBlueprintRuntime> {
	const resolved = format.catalog.resolve(format.blueprintDigest);
	const admission = prepareBlueprintAdmission({
		canonicalBlueprintPackageBytes: resolved.canonicalBlueprintPackageBytes,
		expectedBlueprintDigest: format.blueprintDigest,
	});
	return prepareBlueprintRuntime({
		preparedBlueprintAdmission: admission,
		canonicalBlueprintPackageBytes: resolved.canonicalBlueprintPackageBytes,
		expectedBlueprintDigest: format.blueprintDigest,
		exactArtifactBytes: resolved.exactArtifactBytes,
	});
}
const authoring = (directory: string): { conformance: { initialState: unknown } } =>
	JSON.parse(readFileSync(join(ROOT, directory, "blueprint.json"), "utf8")) as {
		conformance: { initialState: unknown };
	};
const genesis = (): unknown =>
	deepCloneCanonical(authoring("examples/chat/shares-v6-blueprint").conformance.initialState);
/** v5's own initial state (state version 5); v6's is version 6, with charges (row 183 amendment). */
const genesisV5 = (): unknown =>
	deepCloneCanonical(authoring("examples/chat/shares-blueprint").conformance.initialState);
const message = (
	id: string,
	text = `hello ${id}`,
	displayTimeMs = 1_791_662_400_000
): { action: string; clientOperationId: string; displayTimeMs: number; text: string } => ({
	action: "message",
	clientOperationId: id,
	displayTimeMs,
	text,
});

afterEach(() => {
	delete process.env.TS_DRP_DEBUG_BLUEPRINT_PERSISTENT;
});

describe("condition 2: an older build refuses a v6 room", () => {
	it("the released catalog validator (integration-7 c8, byte for byte) refuses the v6 catalog", () => {
		const source = readFileSync(join(ROOT, "packages/blueprint-catalog/fixtures/released-catalog-validation.ts"));
		const blob = createHash("sha1").update(`blob ${source.byteLength}\0`).update(source).digest("hex");
		// git rev-parse 2a793c92e:packages/blueprint-catalog/src/catalog-validation.ts (the same blob at 9e5c9b486, c8).
		expect(blob).toBe("cd29038d1764c98c4bd30db8e336b23876252bdb");
		const files = new Map<string, Uint8Array>([
			["catalog.bin", decode(v6Material.catalogBytes)],
			...Object.entries(v6Material.assets).map(([name, value]) => [name, decode(value)] as const),
		]);
		const read = (name: string): Uint8Array<ArrayBufferLike> => requiredValue(files.get(name));
		expect(codeOf(() => readReleasedCatalog(read))).toBe("BLUEPRINT_RUNTIME_PROFILE_UNSUPPORTED");
		// This build opens it, and every older material still opens in both builds.
		expect(
			codeOf(() =>
				openTrustedBlueprintCatalogBytes({
					catalogBytes: requiredValue(files.get("catalog.bin")),
					assets: Object.fromEntries([...files].filter(([n]) => n !== "catalog.bin")),
				})
			)
		).toBe("ACCEPTED");
		for (const path of [
			"examples/chat/src/chat-shares-catalog-material.json",
			"examples/chat/src/chat-window-catalog-material.json",
			"examples/chat/src/chat-catalog-material.json",
		]) {
			const old = material(path);
			const oldFiles = new Map<string, Uint8Array>([
				["catalog.bin", decode(old.catalogBytes)],
				...Object.entries(old.assets).map(([name, value]) => [name, decode(value)] as const),
			]);
			expect(
				codeOf(() => readReleasedCatalog((name: string) => requiredValue(oldFiles.get(name)))),
				path
			).toBe("ACCEPTED");
		}
	});

	it("an older build's embedded catalogs do not resolve the v6 digest, so its room open refuses", async () => {
		const v6 = catalogs.shared.blueprintDigest;
		for (const old of [catalogs.shares, catalogs.window, catalogs.lifetime] as const) {
			expect(codeOf(() => old.catalog.resolve(v6))).toBe("BLUEPRINT_NOT_CATALOGUED");
			await expect(
				createShippingV3ChatApplication({
					catalog: old.catalog,
					blueprintDigest: v6,
					exactCanonicalGenesisLatchedAclBytes: encodeCanonical({}),
				})
			).rejects.toMatchObject({ code: "BLUEPRINT_NOT_CATALOGUED" });
		}
	});
});

describe("condition 3: a blueprint without the profile runs exactly as before", () => {
	it("v5 through the shared entry is the clone entry: same states, same refusals, input untouched, no adoption", async () => {
		const runtime = await runtimeOf(catalogs.shares);
		const digest = catalogs.shares.blueprintDigest;
		let state = genesisV5();
		const operations = [
			[A, message("m1")],
			[B, message("m2", "x".repeat(600))],
			[A, message("m1")],
			[A, message("m1", "different")], // the reducer throws: an identity conflict
			[C, message("m3")], // the reducer throws: no share
			[A, { action: "causalJoin" }],
			[B, { action: "nope" }], // not in the schema
		] as const;
		for (const [author, operation] of operations) {
			const input = (): {
				expectedBlueprintDigest: string;
				preparedBlueprintRuntime: PreparedBlueprintRuntime;
				state: unknown;
				operation:
					| { action: string; clientOperationId: string; displayTimeMs: number; text: string }
					| { readonly action: "causalJoin" }
					| { readonly action: "nope" };
				executionContext: { author: string };
			} => ({
				expectedBlueprintDigest: digest,
				preparedBlueprintRuntime: runtime,
				state,
				operation,
				executionContext: { author },
			});
			const sharedCode = codeOf(() => applyPreparedBlueprintOperationShared(input()));
			expect(sharedCode).toBe(codeOf(() => applyPreparedBlueprintOperation(input())));
			if (sharedCode !== "ACCEPTED") continue;
			const shared = applyPreparedBlueprintOperationShared(input());
			const cloned = applyPreparedBlueprintOperation(input());
			expect(Buffer.from(encodeCanonical(shared)).equals(Buffer.from(encodeCanonical(cloned)))).toBe(true);
			expect(Object.isFrozen(state)).toBe(false);
			expect(isAdoptedSharedState(shared.state)).toBe(false);
			state = shared.state;
		}
		expect(
			codeOf(() =>
				applyPreparedBlueprintOperationShared({
					expectedBlueprintDigest: digest,
					preparedBlueprintRuntime: runtime,
					state,
					operation: message("m1", "different"),
					executionContext: { author: A },
				})
			)
		).toBe("BLUEPRINT_REDUCER_FAILED");
	});
});

describe("adoption is the clone followed by the plain-data check", () => {
	const clonePath = (value: unknown): string => {
		try {
			const clone = deepCloneCanonical(value);
			assertPlainDataState(clone);
			return Buffer.from(encodeCanonical(clone)).toString("hex");
		} catch {
			return "REFUSED";
		}
	};
	const sharedPath = (value: unknown): string => {
		// The shared entry's steps: adopt, or, for a value the codec does not round-trip stably, the clone path's own.
		let adopted: ReturnType<typeof adoptSharedState>;
		try {
			adopted = adoptSharedState(value);
		} catch {
			return "REFUSED";
		}
		if (adopted === undefined) return `UNSTABLE ${clonePath(value)}`;
		const state = adopted.state;
		expect(isAdoptedSharedState(state) || state === null || typeof state !== "object").toBe(true);
		return Buffer.from(encodeCanonical(state)).toString("hex");
	};
	const nested = (depth: number, leaf: unknown = 1): unknown => (depth === 0 ? leaf : [nested(depth - 1, leaf)]);
	const shared = { a: 1 };
	const cyclic: Record<string, unknown> = {};
	cyclic.self = cyclic;
	const accessor = Object.defineProperty({}, "x", { enumerable: true, get: () => 1 });
	const hidden = Object.defineProperty({ y: 2 }, "x", { enumerable: false, value: 1 });
	const sparse = [1, , 3]; // eslint-disable-line no-sparse-arrays
	const corpus: readonly (readonly [string, unknown])[] = [
		["null", null],
		["booleans", [true, false]],
		["negative zero", { z: -0, list: [-0] }],
		["NaN", [Number.NaN]],
		["Infinity", { x: Number.POSITIVE_INFINITY }],
		["unsafe integer", 2 ** 53],
		["float", 0.1],
		["negative", -12_345],
		["BOM string", "\uFEFFhello"],
		["double BOM string", "\uFEFF\uFEFFhello"],
		["BOM key", { "\uFEFFk": 1 }],
		["inner BOM", "he\uFEFFllo"],
		["lone surrogate", "\uD800"],
		["lone surrogate key", { "\uDC00": 1 }],
		["unicode", { "é": "ü", "日本": "語", "😀": "😀" }],
		["key order", { "b": 1, "a": 2, "10": 3, "2": 4, "aa": 5, "": 6 }],
		["long key", { ["k".repeat(300)]: 1 }],
		["__proto__ key", JSON.parse('{"__proto__": 1}')],
		["null prototype", Object.assign(Object.create(null), { a: 1 })],
		["sparse", sparse],
		["accessor", accessor],
		["non-enumerable", hidden],
		["symbol key", { [Symbol("s")]: 1 }],
		[
			"class",
			new (class Point {
				x = 1;
			})(),
		],
		["Map", new Map([[1, 2]])],
		["Set", new Set([1])],
		["Uint8Array", new Uint8Array(2)],
		["Float64Array", new Float64Array(2)],
		["Date", new Date(0)],
		["bigint", 1n],
		["undefined", { x: undefined }],
		["function", { f: () => 1 }],
		["cycle", cyclic],
		["aliased", { left: shared, right: shared, list: [shared, shared] }],
		["depth 128", nested(128)],
		["depth 129", nested(129)],
		["empty at depth 128", nested(128, [])],
		["empty at depth 129", nested(129, [])],
		["empty collections", { a: [], o: {} }],
	];
	const unstable = new Set(["BOM string", "double BOM string", "BOM key"]);
	it.each(corpus)("%s", (name, value) => {
		// A U+FEFF-led string or key is never adopted (the decoder strips one per round trip); everything else is.
		expect(sharedPath(value)).toBe(unstable.has(name) ? `UNSTABLE ${clonePath(value)}` : clonePath(value));
	});

	it("keeps an adopted node, copies it for every further place, and checks depth and size through it", () => {
		const held = adoptSharedState({ messages: [{ text: "a" }, { text: "b" }], meta: { n: 1 } }).state as {
			messages: readonly object[];
			meta: object;
		};
		expect(Object.isFrozen(held) && Object.isFrozen(held.messages) && Object.isFrozen(held.messages[0])).toBe(true);
		const next = adoptSharedState({ messages: [...held.messages, { text: "c" }], meta: held.meta });
		const state = next.state as typeof held;
		expect(state.messages[0]).toBe(held.messages[0]);
		expect(state.meta).toBe(held.meta);
		expect(next.copied).toBe(3); // the root, the messages array and the new message
		const twice = adoptSharedState({ a: held.meta, b: held.meta, c: held, d: held.messages[1] }).state as Record<
			string,
			object
		>;
		// held.meta is held twice and also lies inside held: held is kept, every other place of meta is a copy.
		expect(twice.c).toBe(held);
		expect(twice.a).not.toBe(held.meta);
		expect(twice.b).not.toBe(held.meta);
		expect(twice.a).not.toBe(twice.b);
		expect(twice.d).not.toBe(held.messages[1]);
		expect(clonePath(twice)).toBe(sharedPath(twice));
		// A kept subtree placed deeper than the clone's depth limit allows is refused, as the clone refuses it.
		const deep = adoptSharedState(nested(100)).state;
		expect(sharedPath(nested(29, deep))).toBe("REFUSED");
		expect(clonePath(nested(29, deep))).toBe("REFUSED");
		expect(sharedPath(nested(28, deep))).not.toBe("REFUSED");
		expect(sharedPath(nested(28, deep))).toBe(clonePath(nested(28, deep)));
	});
});

describe("a shared-state blueprint answers identically on every path", () => {
	it("v6: shared, clone and canonical-bytes paths agree over a seeded operation sequence, and the state is frozen", async () => {
		const runtime = await runtimeOf(catalogs.shared);
		const digest = catalogs.shared.blueprintDigest;
		let seed = 0x5eed;
		const next = (bound: number): number => {
			seed = (Math.imul(seed, 1_103_515_245) + 12_345) >>> 0;
			return (seed >>> 8) % bound;
		};
		let shared: unknown = genesis();
		let cloned: unknown = genesis();
		let bytes = encodeCanonical(genesis());
		let priorBom = false;
		let adoptedSteps = 0;
		for (let step = 0; step < 400; step++) {
			const author = [A, B, C][next(3)];
			const id = `r-${next(40)}`;
			const kind = next(10);
			const operation =
				kind === 0
					? { action: "causalJoin" }
					: kind === 1
						? message(id, "", 1)
						: kind === 2
							? message(id, "y".repeat(1 + next(2500)))
							: kind === 4
								? message(id, "\uFEFF".repeat(1 + next(3)) + "bom") // not stable under the codec
								: message(id, next(3) === 0 ? "changed" : `hello ${id}`, kind === 3 ? -0 : 1_791_662_400_000);
			const input = (
				state: unknown
			): {
				expectedBlueprintDigest: string;
				preparedBlueprintRuntime: PreparedBlueprintRuntime;
				state: unknown;
				operation:
					| { action: string; clientOperationId: string; displayTimeMs: number; text: string }
					| { action: string };
				executionContext: { author: string };
			} => ({
				expectedBlueprintDigest: digest,
				preparedBlueprintRuntime: runtime,
				state,
				operation,
				executionContext: { author },
			});
			let sharedResult: ReturnType<typeof applyPreparedBlueprintOperationShared> | undefined,
				clonedResult: ReturnType<typeof applyPreparedBlueprintOperation> | undefined,
				bytesResult: ReturnType<typeof applyPreparedBlueprintOperationToCanonicalState> | undefined;
			const sharedCode = codeOf(() => (sharedResult = applyPreparedBlueprintOperationShared(input(shared))));
			const clonedCode = codeOf(() => (clonedResult = applyPreparedBlueprintOperation(input(cloned))));
			const bytesCode = codeOf(
				() =>
					(bytesResult = applyPreparedBlueprintOperationToCanonicalState({
						expectedBlueprintDigest: digest,
						preparedBlueprintRuntime: runtime,
						exactCanonicalStateBytes: bytes,
						stateLimits: { maxBytes: 268_435_456, maxDepth: 128, maxItems: 1_000_000 },
						operation,
						executionContext: { author },
					}))
			);
			expect([sharedCode, bytesCode], `step ${step}`).toEqual([clonedCode, clonedCode]);
			if (clonedCode !== "ACCEPTED") continue;
			const s = requiredValue(sharedResult);
			const c = requiredValue(clonedResult);
			const b = requiredValue(bytesResult);
			const hex = (value: unknown): string => Buffer.from(encodeCanonical(value)).toString("hex");
			expect(hex(s.state)).toBe(hex(c.state));
			// The bytes path returns the bytes the clone path's state clone decodes (encodeCanonical of the result), so
			// it is compared through that decode (they differ in bytes only for a U+FEFF-led string, which decode strips).
			expect(hex(decodeCanonical(b.exactCanonicalStateBytes))).toBe(hex(c.state));
			expect(hex(s.output)).toBe(hex(c.output));
			// A result is held adopted and frozen unless the codec could not round-trip it stably: then the reducer saw or
			// returned a U+FEFF-led string (this operation's text, or one the prior state still held).
			const adopted = isAdoptedSharedState(s.state) && Object.isFrozen(s.state);
			const text = (operation as { text?: unknown }).text;
			const bomOperation = typeof text === "string" && text.startsWith("\uFEFF\uFEFF");
			if (!adopted) expect(bomOperation || priorBom, `step ${step}: unadopted without a U+FEFF-led string`).toBe(true);
			else adoptedSteps++;
			priorBom = /"\uFEFF/u.test(JSON.stringify(s.state));
			shared = s.state;
			cloned = c.state;
			bytes = b.exactCanonicalStateBytes;
		}
		const retainedRows = (
			shared as { lanes: readonly (readonly [string, number, readonly (readonly unknown[])[], unknown])[] }
		).lanes.reduce((sum, lane) => sum + lane[2].reduce((chunkSum, chunk) => chunkSum + chunk.length, 0), 0);
		expect(retainedRows).toBeGreaterThan(5);
		expect(adoptedSteps).toBeGreaterThan(50);
	});

	it("debug mode runs both paths on every call and accepts only agreement", async () => {
		// The debug mode is an explicit option (the library's public entry reads no ambient state).
		const crossCheck = { crossCheck: true };
		const runtime = await runtimeOf(catalogs.shared);
		let state: unknown = genesis();
		for (let n = 0; n < 30; n++)
			state = applyPreparedBlueprintOperationShared(
				{
					expectedBlueprintDigest: catalogs.shared.blueprintDigest,
					preparedBlueprintRuntime: runtime,
					state,
					operation: message(`d-${n % 12}`),
					executionContext: { author: n % 2 === 0 ? A : B },
				},
				crossCheck
			).state;
		expect(
			codeOf(() =>
				applyPreparedBlueprintOperationShared(
					{
						expectedBlueprintDigest: catalogs.shared.blueprintDigest,
						preparedBlueprintRuntime: runtime,
						state,
						operation: message("d-0", "different"),
						executionContext: { author: A },
					},
					crossCheck
				)
			)
		).toBe("BLUEPRINT_REDUCER_FAILED");
	});

	it("a non-plain-data state is refused on every path", async () => {
		const runtime = await runtimeOf(catalogs.shared);
		const state = genesis() as Record<string, unknown>;
		const bad = { ...state, extra: new Map() };
		const input = {
			expectedBlueprintDigest: catalogs.shared.blueprintDigest,
			preparedBlueprintRuntime: runtime,
			state: bad,
			operation: { action: "causalJoin" },
			executionContext: { author: A },
		};
		expect(codeOf(() => applyPreparedBlueprintOperationShared(input))).toBe("BLUEPRINT_RESULT_INVALID");
		expect(codeOf(() => applyPreparedBlueprintOperation(input))).toBe("BLUEPRINT_RESULT_INVALID");
	});
});
