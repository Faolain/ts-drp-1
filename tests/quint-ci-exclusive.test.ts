import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import { parseJvmMaxHeapMiB } from "../scripts/quint/quint-ci.mjs";

const REPO_ROOT = resolve(import.meta.dirname, "..");
const QUINT_CI = join(REPO_ROOT, "scripts/quint/quint-ci.mjs");
const REPO_MANIFEST = join(REPO_ROOT, "scripts/quint/manifest.json");
const temporaryRoots: string[] = [];

afterEach(() => {
	while (temporaryRoots.length > 0) {
		const root = temporaryRoots.pop();
		if (root !== undefined) rmSync(root, { force: true, recursive: true });
	}
});

interface ConcurrencyEvent {
	readonly activeBefore: number;
	readonly activeDuring: number;
	readonly activePeers: readonly string[];
	readonly args: readonly string[];
	readonly jvmArgs: string;
	readonly label: string;
}

function createFakeQuintRepo(options: Readonly<{ failExclusive?: boolean }> = {}): {
	readonly eventsPath: string;
	readonly jsonPath: string;
	readonly manifestPath: string;
	readonly root: string;
} {
	const root = mkdtempSync(join(tmpdir(), "quint-ci-exclusive-"));
	temporaryRoots.push(root);
	mkdirSync(join(root, "node_modules/.bin"), { recursive: true });
	mkdirSync(join(root, "packages/demo/formal"), { recursive: true });
	mkdirSync(join(root, "active"), { recursive: true });
	writeFileSync(join(root, "packages/demo/formal/model-a.qnt"), "module a {}\n");
	writeFileSync(join(root, "packages/demo/formal/model-b.qnt"), "module b {}\n");
	writeFileSync(join(root, "packages/demo/formal/model-c.qnt"), "module c {}\n");

	const eventsPath = join(root, "events.jsonl");
	const activeDir = join(root, "active");
	const fakeQuintPath = join(root, "node_modules/.bin/quint");

	const fakeQuint = `#!/usr/bin/env node
import { appendFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const args = process.argv.slice(2);
const sub = args[0] ?? "unknown";
const file = args[1] ?? "";
const initIdx = args.indexOf("--init");
const init = initIdx >= 0 ? args[initIdx + 1] : "";
const jvmArgs = process.env.JVM_ARGS ?? "";
const label = [sub, file.split("/").at(-1), init, jvmArgs].filter(Boolean).join(":");
const activeDir = ${JSON.stringify(activeDir)};
const eventsPath = ${JSON.stringify(eventsPath)};
const failExclusive = ${JSON.stringify(Boolean(options.failExclusive))};
const token = \`\${process.pid}-\${Math.random().toString(36).slice(2)}.lock\`;
const lockFile = join(activeDir, token);

const peersBefore = readdirSync(activeDir);
writeFileSync(lockFile, label);
const sleepMs = sub === "typecheck" ? 40 : 180;
await new Promise((r) => setTimeout(r, sleepMs));
const peersDuring = readdirSync(activeDir).filter((name) => name !== token);
appendFileSync(
	eventsPath,
	JSON.stringify({
		activeBefore: peersBefore.length,
		activeDuring: peersDuring.length,
		activePeers: peersDuring,
		args,
		jvmArgs,
		label,
	}) + "\\n"
);
rmSync(lockFile, { force: true });

if (sub === "verify" && failExclusive && init === "initExplicitExclusive") {
	process.stdout.write("[violation] Invariant violated: safety\\n");
	process.exit(1);
}
process.stdout.write("ok\\n");
process.exit(0);
`;
	writeFileSync(fakeQuintPath, fakeQuint);
	chmodSync(fakeQuintPath, 0o755);

	const manifest = {
		defaults: {
			apalacheVersion: "0.56.1",
			maxSteps: 10,
			nightly: { sampleScale: 2, seeds: 1 },
			samples: 10,
			seed: "7",
			timeoutMs: 30_000,
			verifyTimeoutMs: 30_000,
		},
		external: [
			{
				argv: [
					process.execPath,
					"-e",
					`const fs = require("node:fs"); const path = require("node:path");
const activeDir = ${JSON.stringify(activeDir)};
const eventsPath = ${JSON.stringify(eventsPath)};
const token = process.pid + "-ext.lock";
const lockFile = path.join(activeDir, token);
const before = fs.readdirSync(activeDir);
fs.writeFileSync(lockFile, "external:exclusive");
setTimeout(() => {
  const during = fs.readdirSync(activeDir).filter((n) => n !== token);
  fs.appendFileSync(eventsPath, JSON.stringify({ activeBefore: before.length, activeDuring: during.length, activePeers: during, args: ["external"], jvmArgs: "", label: "external:exclusive" }) + "\\n");
  fs.rmSync(lockFile, { force: true });
}, 140);`,
				],
				exclusive: true,
				name: "exclusive-external",
				timeoutMs: 30_000,
			},
		],
		files: [
			{
				file: "packages/demo/formal/model-a.qnt",
				modules: [
					{
						checks: [
							{ init: "init", invariants: ["safety"], kind: "hold" },
							{ init: "initSecond", invariants: ["safety"], kind: "hold" },
							{ expect: "hold", init: "initNormalVerify", invariants: ["safety"], kind: "verify", maxSteps: 3 },
							{
								exclusive: true,
								expect: "hold",
								init: "initExplicitExclusive",
								invariants: ["safety"],
								kind: "verify",
								maxSteps: 3,
							},
						],
						main: "modA",
					},
				],
			},
			{
				file: "packages/demo/formal/model-b.qnt",
				modules: [
					{
						checks: [
							{ init: "init", invariants: ["safety"], kind: "hold" },
							{ init: "initSecond", invariants: ["safety"], kind: "hold" },
							{
								expect: "hold",
								init: "initAutoHeapExclusive",
								invariants: ["safety"],
								jvmArgs: "-Xmx12g",
								kind: "verify",
								maxSteps: 4,
							},
						],
						main: "modB",
					},
				],
			},
			{
				file: "packages/demo/formal/model-c.qnt",
				modules: [
					{
						checks: [
							{ init: "init", invariants: ["safety"], kind: "hold" },
							{ init: "initSecond", invariants: ["safety"], kind: "hold" },
						],
						main: "modC",
					},
				],
			},
		],
	};

	const manifestPath = join(root, "manifest.json");
	const jsonPath = join(root, "results.json");
	writeFileSync(manifestPath, `${JSON.stringify(manifest, null, "\t")}\n`);
	return { eventsPath, jsonPath, manifestPath, root };
}

describe("scripts/quint/quint-ci.mjs exclusive scheduling", () => {
	it("keeps every heap in the repository manifest within a 16 GB runner", () => {
		const manifest = JSON.parse(readFileSync(REPO_MANIFEST, "utf8")) as {
			files: Array<{ file: string; modules?: Array<{ checks?: Array<{ jvmArgs?: string }> }> }>;
		};
		// A 12 GiB heap got its runner killed three nights in a row: the JVM's own memory comes on top of the heap.
		const oversized = manifest.files.flatMap((entry) =>
			(entry.modules ?? []).flatMap((mod) =>
				(mod.checks ?? [])
					.filter((check) => (parseJvmMaxHeapMiB(check.jvmArgs) ?? 0) > 8 * 1024)
					.map((check) => `${entry.file} ${check.jvmArgs}`)
			)
		);
		expect(oversized).toEqual([]);
	});

	it("checks a tlc verify through a wrapper that imports the model, and shares nightly samples out over seeds", () => {
		const fixture = createFakeQuintRepo();
		const manifest = JSON.parse(readFileSync(fixture.manifestPath, "utf8")) as {
			defaults: { nightly: { seeds?: number } };
			files: Array<{ modules: Array<{ checks: Array<Record<string, unknown>> }> }>;
		};
		manifest.defaults.nightly.seeds = 2;
		const verify = { backend: "tlc", invariants: ["safety", "bounded"], kind: "verify" };
		manifest.files[2].modules[0].checks = [
			{ init: "init", invariants: ["safety"], kind: "hold", samples: 30 },
			{ ...verify, expect: "hold", init: "initWhole", step: "stepOnly" },
			{ ...verify, expect: "hold", init: "initDepth", maxSteps: 5 },
			{ ...verify, expect: "violation", init: "initBroken" },
		];
		writeFileSync(fixture.manifestPath, JSON.stringify(manifest));
		const run = spawnSync(
			process.execPath,
			[
				QUINT_CI,
				"run",
				"--tier",
				"nightly",
				"--repo",
				fixture.root,
				"--manifest",
				fixture.manifestPath,
				"--filter",
				"model-c",
			],
			{ encoding: "utf8" }
		);
		// The fake quint answers "ok" to everything, so the check that must be violated fails, and shows its wrapper.
		expect(run.status, run.stdout).toBe(1);
		expect(run.stdout).toMatch(/PASS verify .* initWhole tlc \[safety,bounded\] hold/);
		expect(run.stdout).toMatch(/PASS verify .* initDepth tlc steps=5 /);
		expect(run.stdout).toMatch(/FAIL verify .* initBroken tlc .* expected violation, got hold/);
		expect(run.stdout).toContain(">   action tlcInit = initBroken");

		const events = readFileSync(fixture.eventsPath, "utf8")
			.trim()
			.split("\n")
			.map((line) => JSON.parse(line) as ConcurrencyEvent);
		const after = (args: readonly string[], flag: string): string => args[args.indexOf(flag) + 1];
		const runs = events.filter((event) => event.args[0] === "run");
		expect(runs.map((event) => [after(event.args, "--seed"), after(event.args, "--max-samples")]).sort()).toEqual([
			["7", "30"],
			["8", "30"],
		]);
		const [whole, depth] = events
			.filter((event) => event.args[0] === "verify" && event.args.includes("tlc"))
			.map((event) => {
				temporaryRoots.push(dirname(event.args[1]));
				return readFileSync(event.args[1], "utf8");
			});
		expect(whole).toMatch(/import modC\.\* from "\.\.\/.*\/packages\/demo\/formal\/model-c"/);
		expect(whole).toContain("action tlcInit = initWhole\n");
		expect(whole).toContain("action tlcStep = stepOnly\n");
		expect(whole).toContain("val tlcInvariant = safety and bounded\n");
		expect(depth).toContain("action tlcInit = all { initDepth, tlcDepth' = 0 }");
		expect(depth).toContain("action tlcStep = all { tlcDepth < 5, step, tlcDepth' = tlcDepth + 1 }");
	});

	it("exports heap parser, exclusive classifier, and deterministic scheduler", async () => {
		const mod = (await import("../scripts/quint/quint-ci.mjs")) as {
			isExclusiveEntry?(entry: Record<string, unknown>): boolean;
			parseJvmMaxHeapMiB?(jvmArgs?: string): number | null;
			scheduleJobs?<T extends { exclusive?: boolean; kind: string; argv?: string[] }, R>(
				list: readonly T[],
				hooks: {
					runJob(job: T): Promise<R>;
					runPool(items: readonly T[], worker: (job: T) => Promise<R>): Promise<R[]>;
				}
			): Promise<R[]>;
		};

		expect(typeof mod.parseJvmMaxHeapMiB).toBe("function");
		expect(typeof mod.isExclusiveEntry).toBe("function");
		expect(typeof mod.scheduleJobs).toBe("function");

		expect(mod.parseJvmMaxHeapMiB?.("-Xmx12g")).toBe(12_288);
		expect(mod.parseJvmMaxHeapMiB?.("-Xms1g -Xmx8192m")).toBe(8_192);
		expect(mod.parseJvmMaxHeapMiB?.("-Xmx4g")).toBe(4_096);
		expect(mod.parseJvmMaxHeapMiB?.(undefined)).toBeNull();

		expect(mod.isExclusiveEntry?.({ exclusive: true })).toBe(true);
		expect(mod.isExclusiveEntry?.({ jvmArgs: "-Xmx12g" })).toBe(true);
		expect(mod.isExclusiveEntry?.({ exclusive: false, jvmArgs: "-Xmx12g" })).toBe(false);
		expect(mod.isExclusiveEntry?.({ jvmArgs: "-Xmx4g" })).toBe(false);
		expect(mod.isExclusiveEntry?.({ kind: "verify" })).toBe(false);

		let active = 0;
		const overlapById: Record<string, number> = {};
		const jobs = [
			{ argv: ["quint", "run"], id: "sim-1", kind: "hold" },
			{ argv: ["quint", "run"], id: "sim-2", kind: "hold" },
			{ argv: ["quint", "verify"], id: "ver-normal", kind: "verify" },
			{ argv: ["quint", "verify"], exclusive: true, id: "ver-exclusive-1", kind: "verify" },
			{ argv: ["quint", "verify"], exclusive: true, id: "ver-exclusive-2", kind: "verify" },
		];

		const runJob = async (job: (typeof jobs)[number]): Promise<string> => {
			active += 1;
			const observedBefore = active - 1;
			await new Promise((resolvePromise) => setTimeout(resolvePromise, 20));
			const observedDuring = active - 1;
			overlapById[job.id] = Math.max(observedBefore, observedDuring);
			active -= 1;
			return job.id;
		};

		const order = await mod.scheduleJobs?.(jobs, {
			runJob,
			runPool: (items, worker) => Promise.all(items.map(worker)),
		});
		expect(overlapById["ver-exclusive-1"]).toBe(0);
		expect(overlapById["ver-exclusive-2"]).toBe(0);
		expect(order).toEqual(["sim-1", "sim-2", "ver-normal", "ver-exclusive-1", "ver-exclusive-2"]);
	});

	it("runs exclusive and -Xmx12g jobs strictly alone in CLI execution while keeping sibling concurrency", () => {
		const fixture = createFakeQuintRepo();
		const run = spawnSync(
			process.execPath,
			[
				QUINT_CI,
				"run",
				"--tier",
				"nightly",
				"--jobs",
				"4",
				"--repo",
				fixture.root,
				"--manifest",
				fixture.manifestPath,
				"--json",
				fixture.jsonPath,
			],
			{ encoding: "utf8" }
		);
		expect(run.status, `${run.stdout}\n${run.stderr}`).toBe(0);

		const events = readFileSync(fixture.eventsPath, "utf8")
			.trim()
			.split("\n")
			.map((line) => JSON.parse(line) as ConcurrencyEvent);
		const exclusiveEvents = events.filter(
			(event) =>
				event.label.includes("initExplicitExclusive") ||
				event.label.includes("initAutoHeapExclusive") ||
				event.label === "external:exclusive"
		);
		expect(exclusiveEvents).toHaveLength(3);
		for (const event of exclusiveEvents) {
			expect(event.activeBefore, `${event.label} started while peers were active`).toBe(0);
			expect(event.activeDuring, `${event.label} overlapped with ${event.activePeers.join(",")}`).toBe(0);
		}

		const concurrentEvents = events.filter((event) => !exclusiveEvents.includes(event));
		expect(concurrentEvents.some((event) => event.activeDuring > 0)).toBe(true);

		const json = JSON.parse(readFileSync(fixture.jsonPath, "utf8")) as {
			problems: string[];
			results: Array<{ exclusive?: boolean; init?: string; kind: string; pass: boolean }>;
			tier: string;
		};
		expect(json.tier).toBe("nightly");
		expect(json.problems).toEqual([]);
		expect(json.results.every((entry) => entry.pass)).toBe(true);
		const exclusiveResults = json.results.filter((entry) => entry.exclusive === true);
		expect(exclusiveResults).toHaveLength(3);
		// Exclusive results always run after all non-exclusive checks finish.
		expect(json.results.slice(-3).every((entry) => entry.exclusive === true)).toBe(true);
	});

	it("propagates failing exclusive check exit code and deterministic JSON report", () => {
		const fixture = createFakeQuintRepo({ failExclusive: true });
		const run = spawnSync(
			process.execPath,
			[
				QUINT_CI,
				"run",
				"--tier",
				"nightly",
				"--jobs",
				"4",
				"--repo",
				fixture.root,
				"--manifest",
				fixture.manifestPath,
				"--json",
				fixture.jsonPath,
			],
			{ encoding: "utf8" }
		);
		expect(run.status).toBe(1);
		const json = JSON.parse(readFileSync(fixture.jsonPath, "utf8")) as {
			results: Array<{ exclusive?: boolean; init?: string; pass: boolean }>;
		};
		const failed = json.results.filter((entry) => !entry.pass);
		expect(failed).toHaveLength(1);
		expect(failed[0]).toMatchObject({ exclusive: true, init: "initExplicitExclusive", pass: false });
	});
});
