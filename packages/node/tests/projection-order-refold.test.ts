import { canonicalWidth } from "@ts-drp/canonical/exact";
import { CausalityIndex, type EpochVertex, topologicalOrder } from "@ts-drp/compaction";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import * as ts from "typescript";
import { expect, it, vi } from "vitest";

import type {
	V3ApplicationProjectionOrderCursor,
	V3ApplicationProjectionOrderResult,
	V3ApplicationProjectionOrderTailResult,
} from "../src/v3-live.js";

// Run the private memo, tail and admission fold together on synthetic registrations, without
// exporting any registration constructor. Native room tests cover the actual activation gate.
const source = readFileSync(new URL("../src/v3-live.ts", import.meta.url), "utf8");
function section(start: string, end: string): string {
	const from = source.indexOf(start);
	const to = source.indexOf(end, from + start.length);
	if (from < 0 || to < 0) throw new Error(`Missing projection source: ${start}`);
	return source.slice(from, to);
}
const body = [
	section("const ArrayIsArray =", "const DRP_ERROR_BRAND ="),
	section("const DIGEST_HEX =", ";") + ";",
	section("const BLUEPRINT_RETRIEVAL_INPUT_KEYS =", ";") + ";",
	...[
		"isObject",
		"snapshotClosedRecord",
		"isDigestHex",
		"nextCapturedMapIterator",
		"copyCloseVertices",
		"foldApplicationProjection",
	].map((name) => section(`function ${name}(`, "\n}") + "\n}"),
	section("function projectedApplicationDependencies(", "export type V3SpeculativeIngressResult"),
]
	.join("\n")
	.replace(/^export /gmu, "");
const js = ts.transpileModule(body, {
	compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.None },
}).outputText;
const ordered = vi.fn(topologicalOrder);
const registrations = new WeakMap<object, object>();
// Of the projection's maps only the rank index stores numbers. Count its writes without
// replacing process-wide intrinsics or exposing the internal rank table to a caller.
let rankWrites = 0;
class CountedMap<K, V> extends Map<K, V> {
	override set(key: K, value: V): this {
		if (typeof value === "number") rankWrites++;
		return super.set(key, value);
	}
}
const { read, tail, fold } = new Function(
	"Map",
	"CausalityIndex",
	"topologicalOrder",
	"canonicalWidth",
	"v3HandleRegistrations",
	"currentRegistration",
	"noteRoomOrderWork",
	`${js}
	return { read: readV3ApplicationProjectionOrder, tail: readV3ApplicationProjectionOrderTail, fold: foldApplicationProjection };`
)(
	CountedMap,
	CausalityIndex,
	ordered,
	canonicalWidth,
	registrations,
	() => true,
	() => undefined
) as {
	read(input: { plane: object }): V3ApplicationProjectionOrderResult;
	tail(input: { plane: object; since?: V3ApplicationProjectionOrderCursor }): V3ApplicationProjectionOrderTailResult;
	fold(
		registration: object,
		base: object,
		vertices: Map<string, EpochVertex>,
		authors: Map<string, { author: string }>,
		charges: Map<string, number>
	): { steps: string[] } | undefined;
};

const hash = (id: number): string => id.toString(16).padStart(64, "0");
const anchor = hash(0);
const scope = { objectId: hash(7701), epoch: 3 };
class Fixture {
	readonly vertices = new Map<string, EpochVertex>([
		[anchor, { ...scope, hash: anchor, kind: "drp-epoch-anchor", dependencies: [] }],
	]);
	readonly authors = new Map<string, { author: string }>();
	readonly charges = new Map([[anchor, 1]]);
	readonly controls = new Set<string>();
	readonly parameters = { maxEpochBytes: 4096, maxEpochVertices: 4096 };
	readonly registration = {
		payload: { provenance: { ...scope, anchorDigest: anchor }, parameters: this.parameters },
		closeVertices: this.vertices,
		index: new CausalityIndex(this.vertices, [anchor]),
		controlVertices: this.controls,
		graphVersion: 0,
	};
	readonly plane = {};
	constructor() {
		registrations.set(this.plane, this.registration);
	}
	readonly append = (digest: string, dependencies: string[]): void => {
		const vertex: EpochVertex = {
			...scope,
			anchor,
			kind: "drp-vertex",
			hash: digest,
			dependencies,
			operation: { digest },
		};
		this.registration.index.append(digest, vertex);
		this.vertices.set(digest, vertex);
		this.authors.set(digest, { author: `writer-${this.registration.graphVersion}` });
		this.registration.graphVersion++;
		this.charges.set(digest, 1);
	};
	readonly refold = (): string[] | undefined => {
		const steps: string[] = [];
		const apply = (operation: { digest: string }, context: { author: string }): void => {
			steps.push(`${operation.digest}/${context.author}`);
		};
		const base = { fork: (): { steps: string[]; apply: typeof apply } => ({ steps, apply }) };
		return fold(this.registration, base, this.vertices, this.authors, this.charges)?.steps;
	};
}

it("orders each graph once per refold and applies exactly the projected operations with their authors", () => {
	const { append, refold, controls, vertices, authors } = new Fixture();
	append(hash(7), [anchor]);
	append(hash(2), [anchor]);
	append(hash(9), [hash(7), hash(2)]);
	append(hash(8), [anchor]);
	append(hash(1), [hash(9)]);
	ordered.mockClear();
	const steps = (digests: string[]): string[] => digests.map((digest) => `${digest}/${authors.get(digest)?.author}`);
	expect(refold()).toEqual(steps(topologicalOrder(vertices, anchor).slice(1)));
	expect(ordered).toHaveBeenCalledTimes(1);
	// Removing the control makes 1 ready before 8. Filtering the unprojected order would be wrong.
	controls.add(hash(9));
	authors.delete(hash(9));
	ordered.mockClear();
	expect(refold()).toEqual(steps([2, 7, 1, 8].map(hash)));
	expect(ordered).toHaveBeenCalledTimes(2);
});

it("keeps graph, antichain, author, control and capacity checks on each refold", () => {
	const { append, refold, controls, vertices, authors, parameters, charges } = new Fixture();
	append(hash(1), [anchor]);
	append(hash(2), [hash(1)]);
	parameters.maxEpochBytes = parameters.maxEpochVertices = 3;
	expect(refold()).toHaveLength(2);
	parameters.maxEpochVertices = 2;
	expect(refold()).toBeUndefined();
	parameters.maxEpochVertices = 3;
	parameters.maxEpochBytes = 2;
	expect(refold()).toBeUndefined();
	parameters.maxEpochBytes = 3;
	charges.delete(hash(2));
	expect(refold()).toBeUndefined();
	charges.set(hash(2), 1);
	controls.add(hash(3));
	expect(refold()).toBeUndefined();
	controls.clear();
	const last = vertices.get(hash(2));
	if (last === undefined) throw new Error("Missing final vertex");
	for (const dependencies of [[anchor, hash(1)], [hash(1), hash(1)], [hash(2)], [hash(3)]]) {
		vertices.set(hash(2), { ...last, dependencies });
		expect(refold()).toBeUndefined();
	}
	vertices.set(hash(2), last);
	expect(refold()).toHaveLength(2);
	authors.delete(hash(2));
	expect(refold()).toBeUndefined();
});

it("matches full Kahn order and every rank across wide shifts, block splits, mixed chains and appends", () => {
	const { plane, registration, append, vertices, controls } = new Fixture();
	const heads = Array<string>(32).fill(anchor);
	const initial = tail({ plane });
	if (!initial.ok) throw new Error("Missing initial order");
	let since = initial.cursor;
	const inserted: string[] = [];
	for (let i = 0; i < 1024; i++) {
		// Descending independent digests force front insertions at 95, 96 and 97 shifted
		// positions. Then exercise interior splits, a join, and repeated final-block splits.
		const digest = i < 256 ? hash(256 - i) : createHash("sha256").update(String(i)).digest("hex");
		const lane = i % heads.length;
		const deps = i < 256 ? [anchor] : i === 768 ? [...heads] : [heads[lane] as string];
		append(digest, deps);
		if (i >= 768) heads.fill(digest);
		else heads[lane] = digest;
		inserted.push(digest);
		if ((i < 94 || i > 98) && (i + 1) % 32 !== 0) continue;
		const expected = topologicalOrder(vertices, anchor).slice(1);
		const result = tail({ plane, since });
		if (!result.ok) throw new Error(`Missing tail at ${i}`);
		expect(result.continued).toBe(true);
		expect(result.cursor.lineage).toBe(initial.cursor.lineage);
		expect(Object.isFrozen(result.cursor.lineage)).toBe(true);
		expect(result.size).toBe(expected.length);
		expect(result.inserted).toEqual(inserted);
		expect(result.rank(anchor)).toBeUndefined();
		expect(result.rank("absent")).toBeUndefined();
		expect(expected.map(result.rank)).toEqual(expected.map((_, index) => index));
		const full = read({ plane });
		if (!full.ok) throw new Error("Missing full projection");
		expect(full.order.digests).toEqual(expected);
		expect(Object.isFrozen(full.order.digests)).toBe(true);
		since = result.cursor;
		inserted.length = 0;
	}
	// A changed control set or a same-sized replacement graph starts a fresh lineage.
	controls.add(heads[0] as string);
	const changed = tail({ plane, since });
	if (!changed.ok) throw new Error("Missing changed order");
	expect(changed.continued).toBe(false);
	expect(changed.inserted).toEqual([]);
	expect(changed.rank(heads[0] as string)).toBeUndefined();
	expect(changed.isControl(heads[0] as string)).toBe(true);
	registration.index = new CausalityIndex(vertices);
	expect(tail({ plane, since: changed.cursor })).toMatchObject({ ok: true, continued: false, inserted: [] });
});

it("promotes a seeded order across a control and keeps already returned orders detached", () => {
	const { plane, controls, append } = new Fixture();
	append(hash(500), [anchor]);
	controls.add(hash(500));
	for (let id = 100; id < 350; id++) append(hash(id), [hash(500)]);
	const before = read({ plane });
	const start = tail({ plane });
	if (!start.ok || !before.ok) throw new Error("Missing seeded order");
	append(hash(4), [hash(500)]);
	append(hash(1), [hash(4)]);
	rankWrites = 0;
	const extended = tail({ plane, since: start.cursor });
	if (!extended.ok) throw new Error("Missing extended order");
	expect(extended.continued).toBe(true);
	expect(rankWrites).toBeGreaterThan(0);
	// Promotion and the next insertion each rewrite at most one block plus the new entry.
	expect(rankWrites).toBeLessThanOrEqual(2 * 97);
	expect(extended.inserted).toEqual([hash(4), hash(1)]);
	expect(extended.rank(hash(500))).toBeUndefined();
	expect(extended.rank(hash(4))).toBe(0);
	expect(extended.rank(hash(1))).toBe(1);
	const seed = Array.from({ length: 250 }, (_, i) => hash(100 + i));
	expect(before.order.digests).toEqual(seed);
	expect(seed.map(extended.rank)).toEqual(seed.map((_, i) => i + 2));
	const foreign = new Fixture();
	expect(tail({ plane: foreign.plane, since: extended.cursor })).toMatchObject({
		ok: true,
		continued: false,
		inserted: [],
	});
});
