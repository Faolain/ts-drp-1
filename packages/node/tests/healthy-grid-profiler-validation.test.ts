import { readFileSync } from "node:fs";
import ts from "typescript";
import { describe, expect, it } from "vitest";

const source = readFileSync(
	new URL("../../../tests/fixtures/startup-discovery/r8-source-binding.pw.ts", import.meta.url),
	"utf8"
);
const healthySource = readFileSync(
	new URL("../../../tests/fixtures/startup-discovery/healthy-grid.ts", import.meta.url),
	"utf8"
);
const ast = ts.createSourceFile("r8-source-binding.pw.ts", source, ts.ScriptTarget.Latest, true);
const names = [
	"validateCriticalCpuProfile",
	"validateCriticalCoverage",
	"selectCriticalTraceCategories",
	"criticalCaptureModes",
	"verifiedCriticalSourceReuse",
];
const declarations = names.map((name) => {
	const declaration = ast.statements.find(
		(node): node is ts.FunctionDeclaration => ts.isFunctionDeclaration(node) && node.name?.text === name
	);
	if (!declaration) throw Error("PROFILE_VALIDATOR_MISSING:" + name);
	return declaration.getText(ast);
});
const code = ts.transpile(declarations.join("\n"), { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext });
const {
	validateCriticalCpuProfile: cpu,
	validateCriticalCoverage: coverage,
	selectCriticalTraceCategories: categories,
	criticalCaptureModes: modes,
	verifiedCriticalSourceReuse: reuse,
} = new Function(
	code +
		";return {validateCriticalCpuProfile,validateCriticalCoverage,selectCriticalTraceCategories,criticalCaptureModes,verifiedCriticalSourceReuse};"
)();
const valid = (): {
	nodes: ({ id: number; children: number[] } | { id: number; children?: undefined })[];
	startTime: number;
	endTime: number;
	samples: number[];
	timeDeltas: number[];
} => ({
	nodes: [{ id: 1, children: [2] }, { id: 2 }],
	startTime: 100,
	endTime: 200,
	samples: [1, 2, 2],
	timeDeltas: [0, 30, 40],
});
const validCoverage = (): {
	timestamp: number;
	result: {
		scriptId: string;
		url: string;
		functions: {
			functionName: string;
			ranges: { startOffset: number; endOffset: number; count: number }[];
			isBlockCoverage: boolean;
		}[];
	}[];
} => ({
	timestamp: 1.5,
	result: [
		{
			scriptId: "17",
			url: "http://localhost/bundle.js",
			functions: [
				{ functionName: "", ranges: [{ startOffset: 0, endOffset: 100, count: 1 }], isBlockCoverage: false },
				{
					functionName: "ordinary",
					ranges: [{ startOffset: 10, endOffset: 80, count: 12345 }],
					isBlockCoverage: false,
				},
			],
		},
	],
});

describe("healthy native profiler evidence validation", () => {
	it("shares source bytes only through independently verified exact SHA256, never URL, length or an inherited alias", () => {
		const hash = "a".repeat(64),
			first = { scriptId: "1", sha256: hash, independentlyFetchedSource: true };
		expect(reuse(hash, [first])).toBe(first);
		expect(reuse("b".repeat(64), [first])).toBeUndefined();
		expect(reuse(undefined, [first])).toBeUndefined();
		expect(reuse(hash, [{ ...first, independentlyFetchedSource: false }])).toBeUndefined();
		expect(reuse(hash.toUpperCase(), [first])).toBeUndefined();
		expect(source).toMatch(/capture\.traceCompleteReceivedAt\s*=\s*performance\.now\(\s*\)/u);
		expect(source).toMatch(
			/bounded\(\s*capture\.traceCompletePromise\s*,\s*"Tracing\.tracingComplete"\s*,\s*45_000\s*\)/u
		);
	});
	it("accepts complete monotone CPU samples and leaves the original profile unchanged", () => {
		const profile = valid(),
			before = JSON.stringify(profile);
		expect(cpu(profile)).toMatchObject({ valid: true, samples: 3, sumTimeDeltas: 70, negativeDeltas: 0 });
		expect(JSON.stringify(profile)).toBe(before);
	});
	it("rejects negative deltas instead of clamping the recorded timeline", () => {
		const profile = valid();
		profile.timeDeltas[1] = -1;
		expect(cpu(profile)).toMatchObject({ valid: false, negativeDeltas: 1, invalidDeltas: 1 });
		expect(profile.timeDeltas[1]).toBe(-1);
	});
	it("checks every sample including late invalid deltas", () => {
		const profile = valid();
		profile.timeDeltas[2] = Number.NaN;
		expect(cpu(profile)).toMatchObject({ valid: false, invalidDeltas: 1 });
	});
	it("rejects cumulative sample timestamps beyond the actual profile end", () => {
		const profile = valid();
		profile.timeDeltas[2] = 100;
		expect(cpu(profile)).toMatchObject({ valid: false, outOfBoundsSamples: 1 });
	});
	it("rejects reversed or absent profile timestamps", () => {
		expect(cpu({ ...valid(), endTime: 50 }).valid).toBe(false);
		expect(cpu({ ...valid(), startTime: undefined }).valid).toBe(false);
	});
	it("rejects a sample referring to an absent node", () => {
		const profile = valid();
		profile.samples[2] = 99;
		expect(cpu(profile)).toMatchObject({ valid: false, unknownSampleIds: 1 });
	});
	it("rejects duplicate IDs and dangling tree children", () => {
		expect(cpu({ ...valid(), nodes: [{ id: 1 }, { id: 1 }] }).valid).toBe(false);
		expect(cpu({ ...valid(), nodes: [{ id: 1, children: [99] }, { id: 2 }] }).valid).toBe(false);
	});
	it("refuses absent or mismatched sampled timelines", () => {
		expect(cpu({ ...valid(), timeDeltas: undefined }).valid).toBe(false);
		expect(cpu({ ...valid(), samples: [1] }).valid).toBe(false);
		expect(cpu({ nodes: {} }).valid).toBe(false);
	});
	it("uses V8 invocation counts independently of CPU sampling", () => {
		expect(coverage(validCoverage())).toMatchObject({
			valid: true,
			scripts: 1,
			functions: 2,
			calls: 12346,
			timestamp: 1.5,
		});
	});
	it("rejects malformed function ranges and nonintegral counts", () => {
		const result = validCoverage();
		result.result[0].functions[1].ranges[0].count = 0.5;
		expect(coverage(result).valid).toBe(false);
		result.result[0].functions[1].ranges[0] = { startOffset: 80, endOffset: 10, count: 0 };
		expect(coverage(result).valid).toBe(false);
	});
	it("rejects missing script identity or coverage timestamp", () => {
		expect(coverage({ ...validCoverage(), timestamp: undefined }).valid).toBe(false);
		const result = validCoverage();
		Reflect.deleteProperty(result.result[0], "scriptId");
		expect(coverage(result).valid).toBe(false);
	});
	it("does not create repeated iframe CDP sessions and bounds the trace end command", () => {
		expect(source).not.toMatch(/newCDPSession\(\s*frame\s*\)/u);
		expect(source).not.toContain("discoverTargets");
		expect(source).toMatch(/bounded\(\s*browserCpu\.send\(\s*"Tracing\.end"\s*\)\s*,\s*"Tracing\.end command"\s*\)/u);
		expect(source).toMatch(/callCount:\s*true\s*,\s*detailed:\s*false\s*,\s*allowTriggeredUpdates:\s*false/u);
		expect(source).toMatch(/capture\.traceEof\s*=\s*true/u);
		expect(source).toMatch(/profileMode\s*===/u);
		expect(source).toMatch(/activeCapture\.endMeta\s*=\s*\{\s*\.\.\.meta\s*\}/u);
	});
	it("selects exact native categories without accidentally enabling profilers or scheduler snapshots", () => {
		expect(
			categories([
				"disabled-by-default-cpu_profiler",
				"disabled-by-default-cpu_profiler.debug",
				"disabled-by-default-v8.cpu_profiler",
				"disabled-by-default-java-heap-profiler",
				"disabled-by-default-sequence_manager.verbose_snapshots",
				"renderer.scheduler",
				"file_system_provider",
				"indexeddb",
				"leveldb",
			])
		).toEqual(["devtools.timeline", "blink.user_timing", "disabled-by-default-v8.gc", "indexeddb", "leveldb"]);
	});
	it("reads partial creator counters without ending the API and does not restart a closed capture", () => {
		expect(source).toMatch(/capture\.partialCreatorSnapshot\s*=\s*true/u);
		expect(source).toMatch(/Reflect\.get\(\s*globalThis\s*,\s*"__r8FunctionSnapshot"\s*\)/u);
		const closedStart = source.search(/if\s*\(\s*criticalFinished\s*\)\s*\{/u);
		const closedEnd = source.search(
			/if\s*\(\s*kind\s*===\s*"begin"\s*\)\s*return\s+startCriticalWindow\(\s*meta\s*\)/u
		);
		expect(closedStart).toBeGreaterThanOrEqual(0);
		expect(closedEnd).toBeGreaterThan(closedStart);
		const closed = source.slice(closedStart, closedEnd);
		expect(closed).toMatch(/return\s*\{\s*ok:\s*true\s*,\s*partial:\s*true\s*,\s*captureClosed:\s*true\s*,?\s*\}/u);
		expect(closed).not.toContain("startCriticalWindow");
	});
	it("never concurrently starts native tracing and the V8 CPU profiler", () => {
		expect(modes("full-calls")).toEqual({ v8CpuProfiling: false, nativeTracing: true, allocationSampling: false });
		expect(modes("cpu-only")).toEqual({ v8CpuProfiling: true, nativeTracing: false, allocationSampling: false });
		expect(modes("self-only")).toEqual({ v8CpuProfiling: false, nativeTracing: false, allocationSampling: false });
		expect(modes("self-trace")).toEqual({ v8CpuProfiling: false, nativeTracing: true, allocationSampling: false });
		expect(source).toMatch(/if\s*\(\s*captureModes\.nativeTracing\s*\)\s*try\s*\{/u);
		expect(source).toMatch(
			/if\s*\(\s*captureModes\.v8CpuProfiling\s*\)\s*\{\s*await\s+cdp\.send\(\s*"Profiler\.start"\s*\)/u
		);
	});
	it("bounds a handoff-only trace without verbose background GC or CPU sampling", () => {
		expect(categories(["IndexedDB", "leveldb", "disabled-by-default-v8.gc"], true)).toEqual([
			"devtools.timeline",
			"blink.user_timing",
			"IndexedDB",
			"leveldb",
		]);
		expect(source).toMatch(
			/if\s*\(\s*criticalTraceFailed\s*\)\s*throw\s+Error\(\s*"PRIOR_NATIVE_TRACE_DID_NOT_JOIN"\s*\)/u
		);
		expect(source).toContain("Observed application bundles only; other debugger/eval scripts are not claimed pinned");
	});
	it("repairs observed native ring overflow by retaining renderer callbacks and GC without verbose IndexedDB/leveldb", () => {
		expect(categories(["IndexedDB", "indexeddb", "leveldb", "disabled-by-default-leveldb"], false, true)).toEqual([
			"devtools.timeline",
			"blink.user_timing",
			"disabled-by-default-v8.gc",
		]);
		expect(source).toMatch(/const\s+sourceScriptsAtBoundary\s*=\s*\[\s*\.\.\.scripts\.values\(\s*\)\s*\]/u);
		expect(source).toMatch(
			/const\s+stopRequestedAt\s*=\s*performance\.now\(\s*\);\s*capture\.stopRequestedAt\s*=\s*stopRequestedAt;/u
		);
		expect(source).toMatch(
			/capture\.deferredBeforeExportMilliseconds\s*=\s*activeExportStartedAt\s*-\s*stopRequestedAt;/u
		);
		expect(source).toMatch(/traceBufferSizeInKb:\s*65536/u);
	});
	it("stops trace production through tiny metadata before serializing the large body/counter snapshots", () => {
		const apiEndOffset = healthySource.search(/const\s+apiEnd\s*=\s*performance\.now\(\s*\)/u);
		expect(apiEndOffset).toBeGreaterThanOrEqual(0);
		const finallyBody = healthySource.slice(apiEndOffset);
		const fullSnapshotOffset = finallyBody.search(/fullSnapshot\s*=\s*endFullFunctionWindow\(\s*\)/u);
		const traceStopOffset = finallyBody.search(/fullBoundary\(\s*"trace-stop"\s*,/u);
		const endOffset = finallyBody.search(/fullBoundary\(\s*"end"\s*,/u);
		expect(fullSnapshotOffset).toBeGreaterThanOrEqual(0);
		expect(traceStopOffset).toBeGreaterThanOrEqual(0);
		expect(endOffset).toBeGreaterThanOrEqual(0);
		expect(fullSnapshotOffset).toBeLessThan(traceStopOffset);
		expect(traceStopOffset).toBeLessThan(endOffset);
		const control = finallyBody.slice(traceStopOffset, endOffset);
		expect(control).not.toContain("exactCriticalCounters");
		expect(control).not.toContain("fullSnapshot");
		expect(source).toMatch(
			/if\s*\(\s*!capture\.traceStarted\s*\|\|\s*capture\.traceEndAcknowledgedAt\s*!==\s*undefined\s*\)\s*return/u
		);
		expect(source).toMatch(/activeCapture\.traceStopControl\.returnedAt\s*=\s*performance\.now\(\s*\)/u);
	});
	it("adds only available exact microtask/task categories for the measured remaining gap", () => {
		expect(
			categories(
				["v8.execute", "toplevel", "disabled-by-default-cpu_profiler", "renderer.scheduler"],
				false,
				true,
				true
			)
		).toEqual(["devtools.timeline", "blink.user_timing", "disabled-by-default-v8.gc", "v8.execute", "toplevel"]);
		expect(categories(["toplevel"], false, true, true)).toEqual([
			"devtools.timeline",
			"blink.user_timing",
			"disabled-by-default-v8.gc",
			"toplevel",
		]);
		expect(source).toMatch(/traceBufferSizeInKb:\s*65536/u);
		expect(source).toMatch(/128\s*\*\s*1024\s*\*\s*1024/u);
	});
});
