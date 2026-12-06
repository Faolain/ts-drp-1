import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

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
			nightly: { sampleScale: 2 },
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
	it("marks high-heap (-Xmx12g) verifies exclusive in the repository manifest", () => {
		const manifest = JSON.parse(readFileSync(REPO_MANIFEST, "utf8")) as {
			files: Array<{
				file: string;
				modules?: Array<{ checks?: Array<{ exclusive?: boolean; jvmArgs?: string; kind: string }> }>;
			}>;
		};
		const bigHeapVerifies: Array<{ exclusive?: boolean; file: string; jvmArgs?: string }> = [];
		for (const entry of manifest.files) {
			for (const mod of entry.modules ?? []) {
				for (const check of mod.checks ?? []) {
					if (check.jvmArgs === "-Xmx12g") {
						bigHeapVerifies.push({ exclusive: check.exclusive, file: entry.file, jvmArgs: check.jvmArgs });
					}
				}
			}
		}
		expect(bigHeapVerifies.length).toBeGreaterThanOrEqual(2);
		expect(bigHeapVerifies.some((entry) => entry.file.endsWith("chat-shares-v6-delta.qnt"))).toBe(true);
		for (const entry of bigHeapVerifies) {
			expect(entry.exclusive, `${entry.file} must be marked exclusive: true`).toBe(true);
		}
	});

	it("exports heap parser, exclusive classifier, and deterministic scheduler", async () => {
		const mod = (await import("../scripts/quint/quint-ci.mjs")) as {
			isExclusiveEntry?: (entry: Record<string, unknown>) => boolean;
			parseJvmMaxHeapMiB?: (jvmArgs?: string) => number | null;
			scheduleJobs?: <T extends { exclusive?: boolean; kind: string; argv?: string[] }, R>(
				list: readonly T[],
				hooks: {
					runJob: (job: T) => Promise<R>;
					runPool: (items: readonly T[], worker: (job: T) => Promise<R>) => Promise<R[]>;
				}
			) => Promise<R[]>;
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
