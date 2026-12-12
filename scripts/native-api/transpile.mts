// Opt-in comparison of the source loaders in canonical-capture-observation and
// creator-ordinary-readiness-producer. Keep extraction outside the emit timings.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { API, ModuleKind, ScriptTarget } from "typescript/sync";

import ts from "../../node_modules/typescript/lib/typescript.js";

const { version } = createRequire(import.meta.url)("typescript/package.json") as { version: string };
const root = new URL("../../", import.meta.url);
const read = (path: string): string => readFileSync(new URL(path, root), "utf8");

function helper(file: string, name: string): string {
	const ast = ts.createSourceFile(file, read("tests/fixtures/startup-discovery/" + file), ts.ScriptTarget.Latest, true);
	const matches = ast.statements.filter((node) => ts.isFunctionDeclaration(node) && node.name?.text === name);
	assert.equal(matches.length, 1, name);
	return matches[0].getText(ast) + "\nreturn " + name + ";";
}

const insertions = helper("build.ts", "applyObservationInsertions");
const currency = helper("critical-observer.ts", "nativeCurrencyEnd");
const codec = read("packages/canonical/src/internal/codec.ts");

function exercise([applyJs, endJs, codecJs]: string[]): Uint8Array {
	const apply = new Function(applyJs)();
	assert.equal(
		apply("f()", [
			{ offset: 0, text: "await " },
			{ offset: 0, end: 1, text: "g" },
		]),
		"await g()"
	);
	const end = new Function(endJs)();
	end(undefined);
	const state: { future?: object } = {};
	const token = { state };
	state.future = token;
	end(token);
	assert.equal(state.future, undefined);
	const replacement = {};
	state.future = replacement;
	end(token);
	assert.equal(state.future, replacement);

	const exports = {} as { encodeCanonical(value: unknown): Uint8Array; decodeCanonical(bytes: Uint8Array): unknown };
	new Function("require", "exports", codecJs)(createRequire(new URL("packages/canonical/package.json", root)), exports);
	const value = [true, 42, "λ", Uint8Array.of(3, 7)];
	const bytes = exports.encodeCanonical(value);
	assert.deepEqual(exports.decodeCanonical(bytes), value);
	return bytes;
}

type Emit = (source: string) => ReturnType<typeof ts.transpileModule> | ReturnType<API["transpileModule"]>;

function check(emit: Emit): { output: string[]; bytes: Uint8Array } {
	const output = [insertions, currency, codec].map((source) => {
		const result = emit(source);
		assert.deepEqual(result.diagnostics ?? [], []);
		return result.outputText;
	});
	// Never execute the deliberately invalid input. Compare spans on this ASCII prefix.
	const result = emit("const missing: = 1;\n" + insertions);
	const errors = result.diagnostics?.map((d) =>
		"messageText" in d
			? [d.code, d.category, d.start, d.length, d.messageText]
			: [d.code, d.category, d.pos, d.end - d.pos, d.text]
	);
	assert.deepEqual(errors, [[1110, 1, 15, 1, "Type expected."]]);
	return { output, bytes: exercise(output) };
}

function benchmark(sources: string[], compilers: [Emit, Emit]): number[] {
	const times: number[][] = [[], []];
	for (let round = 0; round < 12; round++) {
		for (const index of round % 2 ? [1, 0] : [0, 1]) {
			const emit = compilers[index];
			const start = performance.now();
			for (const source of sources) emit(source);
			if (round >= 3) times[index].push(performance.now() - start);
		}
	}
	return times.map((samples) => Number(samples.sort((a, b) => a - b)[4].toFixed(3)));
}

// Use each release's own numeric enums, omitting module for the function bodies.
const classic: Emit = (source) =>
	ts.transpileModule(source, {
		compilerOptions: {
			target: ts.ScriptTarget.ES2022,
			...(source === codec ? { module: ts.ModuleKind.CommonJS } : {}),
		},
		reportDiagnostics: true,
	});
const baseline = check(classic);
assert.equal(baseline.output[0], ts.transpile(insertions, { target: ts.ScriptTarget.ES2022 }));
assert.equal(
	baseline.output[2],
	ts.transpile(codec, { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS })
);
const start = performance.now();
const api = new API();
try {
	const native: Emit = (source) =>
		api.transpileModule(source, {
			compilerOptions: { target: ScriptTarget.ES2022, ...(source === codec ? { module: ModuleKind.CommonJS } : {}) },
			reportDiagnostics: true,
		});
	native(insertions);
	const startupMs = performance.now() - start;
	assert.deepEqual(check(native), baseline);
	console.log("Emit, diagnostics and runtime parity passed. Warm median ms (9 samples), Node", process.version);
	console.log("Native session + first helper (ms)", startupMs.toFixed(3));
	console.table(
		["Two helpers", "CommonJS codec"].map((label, index) => {
			const [classicMs, nativeMs] = benchmark(index ? [codec] : [insertions, currency], [classic, native]);
			return { label, [ts.version]: classicMs, [version]: nativeMs };
		})
	);
} finally {
	api.close();
}
