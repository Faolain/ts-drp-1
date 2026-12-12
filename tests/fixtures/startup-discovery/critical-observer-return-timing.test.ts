import { readFileSync } from "node:fs";
import ts from "typescript";
import { beforeEach, describe, expect, it } from "vitest";

import { context, type CriticalMetric, criticalMetrics, ordinaryIntegrityShape } from "./critical-observer.js";

const begin = (phase: string): unknown => Reflect.get(globalThis, "__warmMetricBegin")(phase);
const returned = <T>(token: unknown, value: T): T => Reflect.get(globalThis, "__warmMetricReturned")(token, value);
const finish = (token: unknown): void => Reflect.get(globalThis, "__warmMetricFinish")(token);
const failed = (token: unknown): void => Reflect.get(globalThis, "__warmMetricFailure")(token);
const row = (): CriticalMetric => [...criticalMetrics.values()][0];
function gate<T>(): { promise: Promise<T>; resolve(value: T): void; reject(error: unknown): void } {
	let resolve!: (value: T) => void, reject!: (error: unknown) => void;
	const promise = new Promise<T>((yes, no) => {
		resolve = yes;
		reject = no;
	});
	return { promise, resolve, reject };
}
// Load the actual build helpers without running the bundle CLI.
const source = readFileSync(new URL("./build.ts", import.meta.url), "utf8");
const buildAst = ts.createSourceFile("build.ts", source, ts.ScriptTarget.Latest, true);
function loadHelper(name: string): string {
	const declaration = buildAst.statements.find(
		(node): node is ts.FunctionDeclaration => ts.isFunctionDeclaration(node) && node.name?.text === name
	);
	if (!declaration) throw Error("ORIGINAL_INSERTION_OWNER_MISSING:" + name);
	return declaration.getText(buildAst);
}
const { applyObservationInsertions: apply, addCompletionObservation } = new Function(
	"ts",
	ts.transpile(
		[
			loadHelper("applyObservationInsertions"),
			loadHelper("addCompletionObservation"),
			"return {applyObservationInsertions, addCompletionObservation};",
		].join("\n"),
		{ target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext }
	)
)(ts);

function runCompletion(
	phase: string,
	promise: Promise<number>,
	completion: string,
	intercept?: () => void
): Promise<number | undefined> {
	const raw = `async function run(){try { return promise; } ${completion}}`;
	const ast = ts.createSourceFile("case.ts", raw, ts.ScriptTarget.Latest, true);
	const edits: { offset: number; text: string }[] = [];
	addCompletionObservation(ast, ast.statements[0], "__metric", phase, edits);
	const code = ts.transpile(apply(raw, edits), { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext });
	return new Function("promise", "intercept", code + "\nreturn run();")(promise, intercept);
}
beforeEach(() => {
	criticalMetrics.clear();
	Reflect.set(globalThis, "__r8CriticalProfiling", true);
	Object.assign(context, { role: "creator", transition: 4, command: "observer-regression" });
});

describe("existing critical observer returned-promise completion", () => {
	it("reports the actual visited byte prerequisite without reading bytes or own getters", () => {
		let getterReads = 0;
		const bytes = new Uint8Array(3),
			bootstrap = new Uint8Array(1);
		Object.defineProperty(bytes, "byteLength", {
			get() {
				getterReads++;
				throw Error("must not run");
			},
			configurable: true,
		});
		const value = { current: { bytes }, scope: {}, history: null, bootstrap, source: null };
		expect(ordinaryIntegrityShape(value, false, new Set<object>([value, bytes]))).toMatchObject({
			supported: false,
			byteLeaves: 1,
			ownAccessorLengths: 1,
			lastVisitedKind: "bytes",
			lastByte: { ownByteLength: "accessor", bootstrapReference: false, intrinsicLengthAvailable: true },
		});
		expect(getterReads).toBe(0);
		const dataBytes = new Uint8Array(2);
		Object.defineProperty(dataBytes, "byteLength", { value: 2, configurable: true });
		const dataValue = { ...value, bootstrap: dataBytes };
		expect(ordinaryIntegrityShape(dataValue, false, new Set<object>([dataValue, dataBytes]))).toMatchObject({
			ownDataLengths: 1,
			ownDataMatchesIntrinsic: 1,
			lastByte: { ownByteLength: "data", ownDataMatchesIntrinsic: true, bootstrapReference: true },
		});
		expect(ordinaryIntegrityShape({ vertex: true }, false, new Set())).toBeUndefined();
	});
	it("keeps new image/coordinator detail inside the mature creator scope without increasing retention", () => {
		for (const [role, transition] of [
			["follower", 4],
			["creator", 3],
		] as const) {
			Object.assign(context, { role, transition });
			expect(begin("native-signing-image-capture")).toBeUndefined();
			expect(begin("retirement-coordinator-sequential-owner")).toBeUndefined();
			expect(begin("recovery-preparation-close-hold-sequential-owner")).toBeUndefined();
		}
		expect(criticalMetrics.size).toBe(0);
		Object.assign(context, { role: "creator", transition: 4 });
		const token = begin("native-signing-image-capture");
		expect(token).toBeDefined();
		Reflect.get(globalThis, "__warmMetricEnd")(token);
		expect(row()).toMatchObject({ entered: 1, completed: 1 });
	});
	it("shares static attribution with the actual codec row without counting the wrapper twice", () => {
		const wrap = Reflect.get(globalThis, "__warmMetricBegin")("canonical-decode-callsite:fixed", 0, true);
		const codec = Reflect.get(globalThis, "__warmMetricBegin")("canonical-decode", 0, true);
		Reflect.get(globalThis, "__warmMetricBytes")(codec, 31);
		Reflect.get(globalThis, "__warmMetricEnd")(codec);
		Reflect.get(globalThis, "__warmMetricEnd")(wrap);
		expect(criticalMetrics.size).toBe(1);
		expect(row()).toMatchObject({ phase: "canonical-decode", entered: 1, completed: 1, inputBytes: 31, thrown: 0 });
		const next = Reflect.get(globalThis, "__warmMetricBegin")("canonical-decode", 0, true);
		Reflect.get(globalThis, "__warmMetricEnd")(next);
		expect(criticalMetrics.has(JSON.stringify(["canonical-decode", "unattributed"]))).toBe(true);
	});
	it("does not invent codec invocations when call argument evaluation fails", () => {
		const wrap = Reflect.get(globalThis, "__warmMetricBegin")("canonical-encode-callsite:argument-failure", 0, true);
		failed(wrap);
		Reflect.get(globalThis, "__warmMetricEnd")(wrap);
		expect(row()).toMatchObject({ phase: "canonical-encode", entered: 0, completed: 0, thrown: 0 });
		const codec = Reflect.get(globalThis, "__warmMetricBegin")("canonical-encode", 0, true);
		failed(codec);
		Reflect.get(globalThis, "__warmMetricEnd")(codec);
		const actual = criticalMetrics.get(JSON.stringify(["canonical-encode", "unattributed"]));
		expect(actual).toMatchObject({ entered: 1, completed: 1, thrown: 1 });
	});
	it("nests same-offset sequential closures inside the generic metric owner", async () => {
		for (const throwing of [false, true]) {
			const raw = `async function run(){${throwing ? "throw failure;" : "return 7;"}}`,
				start = raw.indexOf("{") + 1,
				stop = raw.lastIndexOf("}");
			const code = apply(raw, [
					{ offset: start, text: 'const inner={};events.push("inner-start");try{' },
					{
						offset: stop,
						priority: -1,
						text: '}finally{if(!inner)throw Error("lost-inner");events.push("inner-end");}',
					},
					{ offset: start, text: 'events.push("outer-start");try{' },
					{ offset: stop, text: '}finally{events.push("outer-end");}' },
				]),
				events: string[] = [],
				failure = Error("original-failure");
			const run = new Function("events", "failure", code + ";return run;")(events, failure);
			if (throwing) await expect(run()).rejects.toBe(failure);
			else expect(await run()).toBe(7);
			expect(events).toEqual(["outer-start", "inner-start", "inner-end", "outer-end"]);
		}
	});
	it("preserves the exact returned promise and waits for its settlement", async () => {
		const g = gate<number>(),
			token = begin("returned-task");
		expect(returned(token, g.promise)).toBe(g.promise);
		finish(token);
		expect(row()).toMatchObject({ entered: 1, completed: 0 });
		g.resolve(7);
		expect(await g.promise).toBe(7);
		await Promise.resolve();
		expect(row()).toMatchObject({ completed: 1, thrown: 0 });
	});
	it("does not turn an un-awaited rejection into an original try/catch interception", async () => {
		const g = gate<number>();
		let intercepted = false;
		const result = runCompletion("rejected-task", g.promise, "catch (error) { intercept(); throw error; }", () => {
			intercepted = true;
		});
		expect(row().completed).toBe(0);
		g.reject(Error("original-rejection"));
		await expect(result).rejects.toThrow("original-rejection");
		await Promise.resolve();
		expect(intercepted).toBe(false);
		expect(row()).toMatchObject({ completed: 1, thrown: 1 });
	});
	it("times the selected original finally return, not an overridden pending task", async () => {
		const g = gate<number>();
		const result = runCompletion("finally-return", g.promise, "finally { return 11; }");
		expect(await result).toBe(11);
		expect(row()).toMatchObject({ completed: 1, thrown: 0 });
		g.resolve(7);
		await g.promise;
		expect(row().completed).toBe(1);
	});
	it("retains an original finally throw without waiting for the discarded task", async () => {
		const g = gate<number>();
		const result = runCompletion("finally-throw", g.promise, 'finally { throw Error("original-finally"); }');
		await expect(result).rejects.toThrow("original-finally");
		expect(row()).toMatchObject({ completed: 1, thrown: 1 });
		g.resolve(7);
		await g.promise;
	});
	it("retains a bare finally return and excludes the discarded task", async () => {
		const g = gate<number>();
		const result = runCompletion("finally-bare-return", g.promise, "finally { return; }");
		expect(await result).toBeUndefined();
		expect(row().completed).toBe(1);
		g.resolve(7);
		await g.promise;
	});
});
