import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, readFileSync, realpathSync, statSync, writeFileSync } from "node:fs";
import { cpus, tmpdir } from "node:os";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

interface Resources {
	exclusive?: boolean;
	jvmArgs?: string;
}
interface Check extends Resources {
	kind: "verify" | "hold" | "violate" | "witness";
	init?: string;
	step?: string;
	tier?: string;
	samples?: number;
	maxSteps?: number;
	timeoutMs?: number;
	invariants: string[];
	witnesses?: string[];
	inductiveInvariant?: string;
	backend?: "apalache" | "tlc";
	expect?: string;
	residual?: boolean;
}
interface Model {
	main: string;
	step?: string;
	tests?: string[];
	checks?: Check[];
}
interface Manifest {
	defaults: {
		seed: string;
		apalacheVersion: string;
		nightly: { sampleScale: number; seeds: number };
		timeoutMs: number;
		verifyTimeoutMs: number;
		samples: number;
		maxSteps: number;
	};
	files: { file: string; modules?: Model[]; typecheckOnly?: unknown; delegated?: unknown }[];
	external?: (Resources & { name: string; argv: string[]; timeoutMs: number })[];
}
interface ExecutionOptions {
	timeout: number;
	cwd?: string;
	env?: Record<string, string>;
}
interface ExecutionResult {
	code: number | null;
	out: string;
	ms: number;
	timedOut: boolean;
}
type Job = Resources &
	ExecutionOptions & { file: string; argv: string[]; main?: string; wrapper?: string; seedPart?: number } & (
		| { kind: "typecheck" | "test" | "external"; expectTests?: number; check?: never }
		| { kind: Check["kind"]; check: Check }
	);
interface Verdict {
	pass: boolean;
	why: string;
}
interface Result extends Verdict {
	kind: string;
	file: string;
	main?: string;
	init?: string;
	step?: string;
	exclusive?: boolean;
	ms: number;
}
interface Shard {
	k: number;
	n: number;
}
interface CliContext {
	args: string[];
	command: string;
	opt(name: string): string | undefined;
	repo: string;
	manifestPath: string;
	manifest: Manifest;
	tier: string;
	filter: RegExp;
	jobs: number;
	seed: string;
	shard: Shard;
	quint: string;
	apalacheVersion: string;
	scale: number;
	apalachePort: number;
	verifyDir(): string;
}
interface Source {
	path: string;
	text: string;
	code: string;
	lines: string[];
}
interface Position {
	index: number;
	line: number;
	col: number;
}
interface Span {
	src: Source;
	start: Position;
	end: Position;
}
interface Finding {
	rule: string;
	path: string;
	line: number;
	col: number;
	opLine: number;
	message: string;
	src: Source;
}
interface LintResults {
	errors: string[];
	findings: Finding[];
}
interface Expression {
	id: number;
	kind: string;
	opcode: string;
	args: Expression[];
	name: string;
}
interface Entity {
	kind: string;
	stateVariables: unknown[];
	entities: Entity[];
}
interface Component {
	kind: string;
	entity: Entity;
}
const here = dirname(fileURLToPath(import.meta.url));
export const EXCLUSIVE_HEAP_THRESHOLD_MIB = 4096;

/**
 * Read the last valid maximum heap setting.
 * @param jvmArgs - JVM command-line options.
 * @returns Heap limit in MiB, or null when no limit is present.
 */
export function parseJvmMaxHeapMiB(jvmArgs: unknown): number | null {
	if (typeof jvmArgs !== "string" || jvmArgs.length === 0) return null;
	let maxHeapMiB = null;
	for (const match of jvmArgs.matchAll(/-Xmx(\d+)([kmgt])?\b/gi)) {
		const amount = Number(match[1]);
		if (!Number.isFinite(amount) || amount <= 0) continue;
		const unit = (match[2] ?? "").toLowerCase();
		if (unit === "t") maxHeapMiB = amount * 1024 * 1024;
		else if (unit === "g") maxHeapMiB = amount * 1024;
		else if (unit === "m") maxHeapMiB = amount;
		else if (unit === "k") maxHeapMiB = amount / 1024;
		else maxHeapMiB = amount / (1024 * 1024);
	}
	return maxHeapMiB;
}

/**
 * Apply explicit scheduling overrides before considering heap size.
 * @param entry - Manifest check or external runner.
 * @returns Whether the job must run alone.
 */
export function isExclusiveEntry(entry: Resources | undefined): boolean {
	if (entry?.exclusive === true) return true;
	if (entry?.exclusive === false) return false;
	const heapMiB = parseJvmMaxHeapMiB(entry?.jvmArgs);
	return heapMiB !== null && heapMiB > EXCLUSIVE_HEAP_THRESHOLD_MIB;
}

/**
 * Schedule pooled, serial verification and exclusive work.
 * @param list - Jobs selected for this shard.
 * @param workers - Execution callbacks.
 * @param workers.runJob - Execute one job.
 * @param workers.runPool - Execute independent jobs concurrently.
 * @returns Results of every scheduled job.
 */
export async function scheduleJobs<J extends { kind: string; exclusive?: boolean; argv?: string[] }, R>(
	list: J[],
	{ runJob, runPool }: { runJob(job: J): Promise<R>; runPool(jobs: J[], work: (job: J) => Promise<R>): Promise<R[]> }
): Promise<R[]> {
	const exclusive = list.filter((j) => j.exclusive === true);
	const concurrent = list.filter((j) => j.exclusive !== true);
	const verifies = concurrent.filter((j) => j.kind === "verify");
	const pooled = concurrent.filter((j) => j.kind !== "verify");

	// quint verify talks to one Apalache server (it starts one on the endpoint if none is running), so
	// non-exclusive verify jobs run one at a time in their own lane, beside the pool.
	const lane = (async (): Promise<R[]> => {
		const out = [];
		for (const j of verifies) out.push(await runJob(j));
		return out;
	})();

	// quint downloads and unpacks its Rust evaluator into ~/.quint on the first `quint run`/`quint test`.
	// Concurrent first uses unpack the same tarball at once and fail ("gzip: stdin: unexpected end of
	// file"), so the first evaluator job runs alone before the pool starts.
	const first = pooled.findIndex((j) => j.argv?.[1] === "run" || j.argv?.[1] === "test");
	const warm = first >= 0 ? [await runJob(pooled.splice(first, 1)[0])] : [];
	const [pooledResults, verifyResults] = await Promise.all([runPool(pooled, runJob), lane]);

	// Exclusive jobs (e.g. -Xmx12g Apalache verifies) run strictly alone after every concurrent
	// simulator, external runner, and default-heap verify job has exited.
	const exclusiveResults = [];
	for (const j of exclusive) exclusiveResults.push(await runJob(j));

	return [...warm, ...pooledResults, ...verifyResults, ...exclusiveResults];
}

function createCliContext(argv: string[]): CliContext {
	const args = argv.slice(2);
	const command = args[0] && !args[0].startsWith("--") ? args[0] : "run";
	function opt(name: string): undefined | string;
	function opt(name: string, fallback: string): string;
	function opt(name: string, fallback?: string): string | undefined {
		const i = args.indexOf(`--${name}`);
		return i >= 0 && args[i + 1] !== undefined && !args[i + 1].startsWith("--") ? args[i + 1] : fallback;
	}
	const repo = resolve(opt("repo", resolve(here, "../..")));
	const manifestPath = resolve(opt("manifest", join(here, "manifest.json")));
	const manifest: Manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
	const tier = opt("tier", "pr");
	if (!["pr", "nightly"].includes(tier)) throw new Error(`unknown tier ${tier}`);
	const filter = new RegExp(opt("filter", "."));
	const jobs = Number(opt("jobs", String(Math.max(1, Math.min(4, Math.floor(cpus().length / 2))))));
	const seed = String(opt("seed", manifest.defaults.seed));
	const shard = ((): Shard => {
		const raw = opt("shard", "1/1");
		const m = /^(\d+)\/(\d+)$/.exec(raw);
		const k = m ? Number(m[1]) : NaN;
		const n = m ? Number(m[2]) : NaN;
		if (!(n >= 1 && k >= 1 && k <= n)) throw new Error(`--shard wants K/N with 1 <= K <= N, got ${raw}`);
		return { k, n };
	})();
	const quint = existsSync(join(repo, "node_modules/.bin/quint")) ? join(repo, "node_modules/.bin/quint") : "quint";
	const apalacheVersion = process.env.APALACHE_VERSION ?? manifest.defaults.apalacheVersion;
	const scale = tier === "nightly" ? manifest.defaults.nightly.sampleScale : 1;
	// A private Apalache server port: the default 8822 is shared by every quint verify on the host, and a
	// concurrent run elsewhere would otherwise answer (or drop) this run's checks.
	const apalachePort = Number(process.env.QUINT_APALACHE_PORT ?? 20000 + (process.pid % 10000));
	let verifyCwd: string | undefined;
	const verifyDir = (): string => (verifyCwd ??= realpathSync(mkdtempSync(join(tmpdir(), "quint-verify-"))));
	return {
		args,
		command,
		opt,
		repo,
		manifestPath,
		manifest,
		tier,
		filter,
		jobs,
		seed,
		shard,
		quint,
		apalacheVersion,
		scale,
		apalachePort,
		verifyDir,
	};
}

let args: CliContext["args"];
let command: CliContext["command"];
let opt: CliContext["opt"];
let repo: CliContext["repo"];
let manifestPath: CliContext["manifestPath"];
let manifest: CliContext["manifest"];
let tier: CliContext["tier"];
let filter: CliContext["filter"];
let jobs: CliContext["jobs"];
let seed: CliContext["seed"];
let shard: CliContext["shard"];
let quint: CliContext["quint"];
let apalacheVersion: CliContext["apalacheVersion"];
let scale: CliContext["scale"];
let apalachePort: CliContext["apalachePort"];
let verifyDir: CliContext["verifyDir"];

// ---- model inventory --------------------------------------------------------------------------------
function walk(dir: string, out: string[] = []): string[] {
	for (const name of readdirSync(dir)) {
		if (name === "node_modules" || name === "dist" || name.startsWith(".")) continue;
		const path = join(dir, name);
		if (statSync(path).isDirectory()) walk(path, out);
		else if (name.endsWith(".qnt")) out.push(relative(repo, path));
	}
	return out;
}
const modelFiles = (): string[] => walk(join(repo, "packages")).sort();

function coverageProblems(): string[] {
	const listed = new Map(manifest.files.map((e) => [e.file, e]));
	const problems = [];
	for (const file of modelFiles())
		if (!listed.has(file)) problems.push(`${file} is not in ${relative(repo, manifestPath)}`);
	for (const file of listed.keys())
		if (!existsSync(join(repo, file))) problems.push(`${relative(repo, manifestPath)} names missing ${file}`);
	for (const e of manifest.files) {
		const kinds = (["modules", "typecheckOnly", "delegated"] as const).filter((k) => e[k] !== undefined);
		if (kinds.length !== 1) problems.push(`${e.file}: needs exactly one of modules / typecheckOnly / delegated`);
	}
	return problems;
}

// ---- process execution --------------------------------------------------------------------------------
function exec(argv: string[], { timeout, cwd = repo, env = {} }: ExecutionOptions): Promise<ExecutionResult> {
	return new Promise((done) => {
		const t0 = Date.now();
		// Own process group: on timeout the whole group dies, including the Apalache server JVM that
		// quint verify starts (killing quint alone leaves that JVM checking at full CPU).
		const child = spawn(argv[0], argv.slice(1), { cwd, env: { ...process.env, ...env }, detached: true });
		let out = "";
		child.stdout.on("data", (d) => (out += d));
		child.stderr.on("data", (d) => (out += d));
		const timer = setTimeout(() => {
			try {
				if (child.pid === undefined) return;
				process.kill(-child.pid, "SIGKILL");
			} catch {
				child.kill("SIGKILL");
			}
		}, timeout);
		child.on("close", (code, signal) => {
			clearTimeout(timer);
			done({ code, out, ms: Date.now() - t0, timedOut: signal === "SIGKILL" });
		});
	});
}

async function pool<T, R>(items: T[], worker: (item: T) => Promise<R>): Promise<R[]> {
	const results = new Array<R>(items.length);
	let next = 0;
	await Promise.all(
		Array.from({ length: Math.min(jobs, items.length) }, async () => {
			while (next < items.length) {
				const i = next++;
				results[i] = await worker(items[i]);
			}
		})
	);
	return results;
}

const violatedIn = (out: string): string[] => [...out.matchAll(/❌ (\w+)/g)].map((m) => m[1]);
const witnessCounts = (out: string): Record<string, number> =>
	Object.fromEntries([...out.matchAll(/^(\w+) was witnessed in (\d+) trace/gm)].map((m) => [m[1], Number(m[2])]));
const escapeRe = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

// ---- job construction ---------------------------------------------------------------------------------
function inTier(check: Check): boolean {
	const t = check.tier ?? (check.kind === "verify" ? "nightly" : "pr");
	return t === "pr" || tier === "nightly";
}

// The nightly `hold` and `witness` samples are shared out over this many seeds, one job each: the same number of
// traces, without one single-threaded simulation running into the time limit that the PR tier's samples were given.
const seedsOf = (c: Check): number =>
	tier === "nightly" && c.kind !== "violate" ? manifest.defaults.nightly.seeds : 1;

function simArgv(file: string, mod: Model, c: Check, part: number): string[] {
	const samples = Math.round(
		((c.samples ?? manifest.defaults.samples) * (c.kind === "violate" ? 1 : scale)) / seedsOf(c)
	);
	const argv = [
		quint,
		"run",
		file,
		"--main",
		mod.main,
		"--init",
		c.init ?? "init",
		"--step",
		c.step ?? mod.step ?? "step",
	];
	argv.push("--max-samples", String(samples), "--max-steps", String(c.maxSteps ?? manifest.defaults.maxSteps));
	argv.push("--seed", String(Number(seed) + part), "--n-threads", "1", "--verbosity", "1");
	if (c.invariants?.length) argv.push("--invariants", ...c.invariants);
	if (c.witnesses?.length) argv.push("--witnesses", ...c.witnesses);
	return argv;
}

// TLC takes its workers and heap from a file. 4 GiB fits a 16 GB runner beside the simulator pool.
function tlcConfig(jvmArgs = "-Xmx4g"): string {
	const path = join(verifyDir(), `tlc${jvmArgs.replace(/\W/g, "_")}.json`);
	writeFileSync(path, JSON.stringify({ workers: 4, maxHeap: jvmArgs }));
	return path;
}

// quint refuses to translate for TLC an action that one init and a `run` or another init share (QNT409), as the
// parameterized `initWith` of most models is. A module that imports the model and names only what is checked
// leaves the rest out, so the model itself is checked unchanged. TLC has no depth limit of its own: a check with
// `maxSteps` counts its steps, one without covers every reachable state.
function tlcWrapper(file: string, main: string, init: string, step: string, c: Check): string {
	// quint resolves an import against the importing file's folder, also one that starts with "/".
	const model = relative(verifyDir(), join(repo, file)).replace(/\.qnt$/, "");
	const bounded = c.maxSteps !== undefined;
	return `module tlcCheck {
  import ${main}.* from "${model}"
${bounded ? "  var tlcDepth: int\n" : ""}  action tlcInit = ${bounded ? `all { ${init}, tlcDepth' = 0 }` : init}
  action tlcStep = ${bounded ? `all { tlcDepth < ${c.maxSteps}, ${step}, tlcDepth' = tlcDepth + 1 }` : step}
  val tlcInvariant = ${c.invariants.join(" and ")}
}
`;
}

function buildJobs(): Job[] {
	const list: Job[] = [];
	const timeout = manifest.defaults.timeoutMs;
	for (const e of manifest.files) {
		if (!filter.test(e.file)) continue;
		list.push({ kind: "typecheck", file: e.file, argv: [quint, "typecheck", e.file], timeout });
		for (const mod of e.modules ?? []) {
			if (mod.tests?.length) {
				const match = `^(${mod.tests.map(escapeRe).join("|")})$`;
				list.push({
					kind: "test",
					file: e.file,
					main: mod.main,
					expectTests: mod.tests.length,
					timeout,
					argv: [
						quint,
						"test",
						e.file,
						"--main",
						mod.main,
						"--match",
						match,
						"--max-samples",
						tier === "nightly" ? "20" : "1",
						"--seed",
						seed,
					],
				});
			}
			for (const c of mod.checks ?? []) {
				if (!inTier(c)) continue;
				if (c.kind === "verify") {
					// Apalache writes _apalache-out/ into its working directory: keep it out of the checkout.
					const exclusive = isExclusiveEntry(c);
					const init = c.init ?? "init";
					const step = c.step ?? mod.step ?? "step";
					const tlc = c.backend === "tlc";
					const wrapper = tlc ? tlcWrapper(e.file, mod.main, init, step, c) : undefined;
					const wrapperPath = join(verifyDir(), `tlc-${list.length}.qnt`);
					if (wrapper) writeFileSync(wrapperPath, wrapper);
					const argv = [
						quint,
						"verify",
						...(tlc
							? [wrapperPath, "--main", "tlcCheck", "--init", "tlcInit", "--step", "tlcStep"]
							: [join(repo, e.file), "--main", mod.main, "--init", init, "--step", step]),
						...(tlc
							? ["--invariant", "tlcInvariant", "--backend", "tlc", "--tlc-config", tlcConfig(c.jvmArgs)]
							: ["--max-steps", String(c.maxSteps), "--invariant", c.invariants.join(",")]),
						...(c.inductiveInvariant ? ["--inductive-invariant", c.inductiveInvariant] : []),
						"--apalache-version",
						apalacheVersion,
						// A check with its own JVM options never reuses the shared endpoint's server (started with the default heap).
						"--server-endpoint",
						`localhost:${c.jvmArgs && !tlc ? apalachePort + 1 : apalachePort}`,
					];
					list.push({
						kind: "verify",
						file: e.file,
						main: mod.main,
						check: c,
						argv,
						...(wrapper ? { wrapper } : {}),
						cwd: verifyDir(),
						timeout: c.timeoutMs ?? manifest.defaults.verifyTimeoutMs,
						...(exclusive ? { exclusive: true } : {}),
						...(c.jvmArgs && !tlc ? { env: { JVM_ARGS: c.jvmArgs } } : {}),
					});
				} else {
					const exclusive = isExclusiveEntry(c);
					for (let part = 0; part < seedsOf(c); part++)
						list.push({
							kind: c.kind,
							file: e.file,
							main: mod.main,
							check: c,
							argv: simArgv(e.file, mod, c, part),
							timeout: c.timeoutMs ?? timeout,
							...(part ? { seedPart: part } : {}),
							...(exclusive ? { exclusive: true } : {}),
						});
				}
			}
		}
	}
	if (tier === "nightly") {
		for (const x of manifest.external ?? []) {
			if (!filter.test(x.name)) continue;
			const exclusive = isExclusiveEntry(x);
			list.push({
				kind: "external",
				file: x.name,
				argv: x.argv,
				timeout: x.timeoutMs,
				...(exclusive ? { exclusive: true } : {}),
			});
		}
	}
	if (shard.n === 1) return list;
	if (tier === "pr") return list.filter((_, i) => i % shard.n === shard.k - 1);

	// Pack the largest timeout budgets first. Stable ties make assignment reproducible
	// across runners. Preserve manifest order within each shard for the scheduler.
	const budgets = Array<number>(Math.min(shard.n, list.length)).fill(0);
	const selected = new Set<Job>();
	for (const job of [...list].sort((a, b) => b.timeout - a.timeout)) {
		const index = budgets.indexOf(Math.min(...budgets));
		budgets[index] += job.timeout;
		if (index === shard.k - 1) selected.add(job);
	}
	return list.filter((job) => selected.has(job));
}

// ---- judgement ----------------------------------------------------------------------------------------
function judge(j: Job, r: ExecutionResult): Verdict {
	if (r.timedOut) return { pass: false, why: `TIMEOUT after ${j.timeout} ms` };
	const violated = /\[violation\]|Invariant violated|error: Invariant/.test(r.out);
	const kind = j.kind;
	switch (kind) {
		case "typecheck":
			return r.code === 0 ? { pass: true, why: "ok" } : { pass: false, why: "does not typecheck" };
		case "test": {
			const passing = Number(r.out.match(/(\d+) passing/)?.[1] ?? 0);
			if (r.code !== 0) return { pass: false, why: "test failed" };
			if (passing !== j.expectTests) return { pass: false, why: `ran ${passing} of ${j.expectTests} tests` };
			return { pass: true, why: `${passing} tests` };
		}
		case "hold":
		case "witness": {
			if (violated) return { pass: false, why: `VIOLATED ${violatedIn(r.out).join(", ")}` };
			if (r.code !== 0) return { pass: false, why: `error (exit ${r.code})` };
			const counts = witnessCounts(r.out);
			const missing = (j.check.witnesses ?? []).filter((w) => !counts[w]);
			if (missing.length) return { pass: false, why: `VACUOUS: never reached ${missing.join(", ")}` };
			return { pass: true, why: "held" };
		}
		case "violate": {
			if (!violated) {
				if (r.code === 0 && j.check.residual)
					return {
						pass: false,
						why: "RESIDUAL CLOSED: this known-open violation no longer reproduces; if a fix closed it, turn it into a hold check",
					};
				return r.code === 0
					? {
							pass: false,
							why: "STALE COUNTEREXAMPLE: the pre-fix variant no longer violates; the model drifted or needs more samples",
						}
					: { pass: false, why: `error (exit ${r.code})` };
			}
			const hit = violatedIn(r.out);
			const wanted = j.check.invariants.filter((i) => !hit.includes(i));
			if (hit.length && wanted.length === j.check.invariants.length)
				return { pass: false, why: `violated ${hit.join(", ")}, not ${j.check.invariants.join(", ")}` };
			return { pass: true, why: `violated ${hit.join(", ") || j.check.invariants.join(", ")}` };
		}
		case "verify": {
			const expect = j.check.expect ?? "hold";
			const outcome = violated ? "violation" : r.code === 0 ? "hold" : "error";
			return { pass: outcome === expect, why: outcome === expect ? outcome : `expected ${expect}, got ${outcome}` };
		}
		case "external":
			return r.code === 0 ? { pass: true, why: "ok" } : { pass: false, why: `exit ${r.code}` };
		default:
			return { pass: false, why: `unknown check kind ${kind}` };
	}
}

// ---- precedence lint ----------------------------------------------------------------------------------
const CONNECTIVES = new Set(["and", "or", "implies", "iff"]);
const lintFixtureDir = join(here, "lint-fixtures");

// Source text with comments blanked out (same length, newlines kept), so gaps between operands can be read.
function stripComments(src: string): string {
	return src.replace(/\/\*[\s\S]*?\*\/|\/\/[^\n]*/g, (m) => m.replace(/[^\n]/g, " "));
}

// Lints one file: returns findings in every source file the parse touched (imports included).
async function lintFile(file: string, tmp: string): Promise<{ error?: string; findings?: Finding[] }> {
	const base = join(tmp, file.replaceAll("/", "__"));
	const parsed = await exec([quint, "parse", file, "--out", `${base}.ir.json`, "--source-map", `${base}.map.json`], {
		timeout: manifest.defaults.timeoutMs,
	});
	if (parsed.code !== 0 || !existsSync(`${base}.map.json`))
		return { error: `${file}: quint parse failed\n${parsed.out.trim()}` };
	const typed = await exec([quint, "typecheck", file, "--out", `${base}.tc.json`], {
		timeout: manifest.defaults.timeoutMs,
	});
	if (typed.code !== 0 || !existsSync(`${base}.tc.json`)) {
		// --out suppresses the console report: rerun without it to show why.
		const why = await exec([quint, "typecheck", file], { timeout: manifest.defaults.timeoutMs });
		return { error: `${file}: quint typecheck failed\n${why.out.trim().split("\n").slice(0, 12).join("\n")}` };
	}
	const ir = JSON.parse(readFileSync(`${base}.ir.json`, "utf8"));
	const tc = JSON.parse(readFileSync(`${base}.tc.json`, "utf8"));
	const { sourceIndex, map } = JSON.parse(readFileSync(`${base}.map.json`, "utf8"));
	// The effects come from a second parse: the ids must name the same nodes.
	if (JSON.stringify(ir.modules) !== JSON.stringify(tc.modules))
		return { error: `${file}: parse and typecheck IR ids differ; cannot read effects` };
	const sources = new Map();
	const source = (i: number): Source => {
		if (!sources.has(i)) {
			const text = readFileSync(sourceIndex[i], "utf8");
			sources.set(i, {
				path: relative(repo, sourceIndex[i]),
				text,
				code: stripComments(text),
				lines: text.split("\n"),
			});
		}
		return sources.get(i);
	};
	const span = (e: Expression): Span | undefined =>
		map[e.id] && { src: source(map[e.id][0]), start: map[e.id][1], end: map[e.id][2] };
	// Does the expression assign state? Only a concrete state variable counts: a parameter's or a let's
	// effect carries an unconstrained `update` entity variable, yet it is a plain value.
	const concrete = (ent: Entity): boolean =>
		ent?.kind === "concrete"
			? ent.stateVariables.length > 0
			: ent?.kind === "union"
				? ent.entities.some(concrete)
				: false;
	const updates = (e: Expression): boolean => {
		const eff = tc.effects[e.id]?.effect;
		if (eff)
			return (
				eff.kind === "concrete" && eff.components.some((c: Component) => c.kind === "update" && concrete(c.entity))
			);
		return JSON.stringify(e).includes('"opcode":"assign"');
	};
	// The operand that ends (or starts) textually next to a connective: descend through nested infix connectives.
	const rightmost = (e: Expression): Expression =>
		e.kind === "app" && CONNECTIVES.has(e.opcode) && e.args.length ? rightmost(e.args[e.args.length - 1]) : e;
	const leftmost = (e: Expression): Expression =>
		e.kind === "app" && CONNECTIVES.has(e.opcode) && e.args.length ? leftmost(e.args[0]) : e;
	// The code between two nodes, e.g. "and" for an infix split, "," for a block `and { ... }` element.
	const gap = (a: Expression, b: Expression): string | undefined => {
		const sa = span(a),
			sb = span(b);
		if (!sa || !sb || sa.src !== sb.src) return undefined;
		return sa.src.code.slice(sa.end.index + 1, sb.start.index).replace(/\s+/g, "");
	};
	const findings: Finding[] = [];
	const report = (rule: string, assign: Expression, opNode: Expression, message: string): void => {
		const s = span(assign);
		if (!s) throw new Error("Missing assignment source location");
		const op = span(opNode) ?? s;
		findings.push({
			rule,
			path: s.src.path,
			line: s.start.line + 1,
			col: s.start.col + 1,
			opLine: op.start.line + 1,
			message,
			src: s.src,
		});
	};
	const visit = (node: unknown): void => {
		if (!node || typeof node !== "object") return;
		const e = node as Expression;
		if (e.kind === "app" && CONNECTIVES.has(e.opcode)) {
			for (let i = 0; i + 1 < e.args.length; i++) {
				const left = rightmost(e.args[i]);
				const next = leftmost(e.args[i + 1]);
				if (left.kind !== "app" || left.opcode !== "assign" || updates(next)) continue;
				const g = gap(left, e.args[i + 1]);
				// Only an infix split leaves just the operator (and any opening parens) between the operands;
				// a `)` there means the assignment was closed off, a `,` means a block form.
				if (g === undefined || !new RegExp(`^${e.opcode}\\(*$`).test(g)) continue;
				const v = left.args[0].name;
				report(
					"assign-conj",
					left,
					next,
					`\`${v}' = ...\` is split by a top-level \`${e.opcode}\`: it parses as \`(${v}' = ...) ${e.opcode} ...\`; parenthesize the intended right-hand side`
				);
			}
		}
		if (e.kind === "app" && e.opcode === "assign" && e.args[1]?.kind === "app" && e.args[1].opcode === "ite") {
			let branch = e.args[1];
			while (branch.kind === "app" && branch.opcode === "ite") branch = branch.args[2];
			if (branch.kind === "app" && CONNECTIVES.has(branch.opcode) && branch.args.length === 2) {
				const g = gap(rightmost(branch.args[0]), branch.args[1]);
				const s = span(branch);
				const before = s && s.src.code.slice(0, s.start.index).trimEnd().at(-1);
				if (g !== undefined && new RegExp(`^${branch.opcode}\\(*$`).test(g) && before !== "(") {
					const v = e.args[0].name;
					report(
						"assign-else",
						e,
						branch.args[1],
						`the last \`else\` of \`${v}' = if ...\` swallows a top-level \`${branch.opcode}\`; parenthesize the else branch or the whole if`
					);
				}
			}
		}
		for (const v of Object.values(e)) {
			if (!v || typeof v !== "object") continue;
			if (Array.isArray(v)) v.forEach(visit);
			else visit(v);
		}
	};
	for (const m of ir.modules) visit(m.declarations);
	return { findings };
}

const allowed = (f: Finding): boolean => {
	const re = new RegExp(`//\\s*quint-lint:\\s*allow-${f.rule}\\s*\\(\\s*[^)\\s][^)]*\\)`);
	return [f.line - 1, f.line, f.opLine].some((n) => n >= 1 && re.test(f.src.lines[n - 1] ?? ""));
};

async function lintFiles(files: string[]): Promise<LintResults> {
	const tmp = mkdtempSync(join(tmpdir(), "quint-lint-"));
	const results = await pool(files, (f) => lintFile(f, tmp));
	const errors = results.flatMap((r) => (r.error ? [r.error] : []));
	const seen = new Map<string, Finding>();
	for (const r of results)
		for (const f of r.findings ?? []) seen.set(`${f.rule}:${f.path}:${f.line}:${f.col}:${f.opLine}`, f);
	const findings = [...seen.values()].sort((a, b) => a.path.localeCompare(b.path) || a.line - b.line || a.col - b.col);
	return { errors, findings };
}

// The lint's own regression check: on the fixtures, the flagged lines must be exactly the marked ones.
async function lintSelfTest(): Promise<{ problems: string[]; files: number; expected: number }> {
	if (!existsSync(lintFixtureDir)) return { problems: [], files: 0, expected: 0 };
	const files = readdirSync(lintFixtureDir)
		.filter((n) => n.endsWith(".qnt"))
		.map((n) => relative(repo, join(lintFixtureDir, n)));
	const { errors, findings } = await lintFiles(files);
	const problems = [...errors];
	const got = new Set(findings.filter((f) => !allowed(f)).map((f) => `${f.path}:${f.line}: ${f.rule}`));
	const want = new Set<string>();
	for (const file of files)
		readFileSync(join(repo, file), "utf8")
			.split("\n")
			.forEach((l, i) => {
				for (const m of l.matchAll(/quint-lint-expect:\s*([\w-]+)/g)) want.add(`${file}:${i + 1}: ${m[1]}`);
			});
	for (const k of want) if (!got.has(k)) problems.push(`self-test: missed ${k}`);
	for (const k of got) if (!want.has(k)) problems.push(`self-test: unexpected ${k}`);
	return { problems, files: files.length, expected: want.size };
}

async function lint(): Promise<void> {
	const self = await lintSelfTest();
	for (const p of self.problems) console.log(`FAIL lint ${p}`);
	// Explicit .qnt arguments replace the manifest list (an ad-hoc check of a file outside it).
	const named = args
		.slice(1)
		.filter((a) => a.endsWith(".qnt"))
		.map((a) => relative(repo, resolve(a)));
	const files = named.length ? named : manifest.files.map((e) => e.file).filter((f) => filter.test(f));
	const { errors, findings } = await lintFiles(files);
	for (const e of errors) console.log(`FAIL lint ${e}`);
	let allowedCount = 0;
	let bad = 0;
	for (const f of findings) {
		if (allowed(f)) {
			allowedCount++;
			continue;
		}
		bad++;
		const opAt = f.opLine !== f.line ? ` (operator operand at line ${f.opLine})` : "";
		console.log(
			`${f.path}:${f.line}:${f.col}: ${f.rule}: ${f.message}${opAt}\n     | ${f.src.lines[f.line - 1].trim()}`
		);
	}
	const failed = bad + errors.length + self.problems.length;
	console.log(
		`\nquint-ci lint: ${files.length} files, ${bad} findings, ${allowedCount} allowed, ${errors.length} errors; self-test ${self.problems.length ? "FAILED" : "ok"} (${self.expected} marked in ${self.files} fixtures)`
	);
	process.exit(failed ? 1 : 0);
}

// ---- commands -----------------------------------------------------------------------------------------
const label = (j: Job): string =>
	[
		j.kind.padEnd(9),
		j.main ?? "",
		j.file,
		j.check?.step ? `step=${j.check.step}` : "",
		j.check?.init && j.check.init !== "init" ? j.check.init : "",
		j.check?.backend === "tlc" ? `tlc${j.check.maxSteps === undefined ? "" : ` steps=${j.check.maxSteps}`}` : "",
		j.check?.inductiveInvariant ? `inductive=${j.check.inductiveInvariant}` : "",
		j.check?.jvmArgs ? `jvm=${j.check.jvmArgs}` : "",
		j.exclusive ? "exclusive" : "",
		j.seedPart ? `seed+${j.seedPart}` : "",
		j.check?.invariants && j.kind !== "hold" ? `[${j.check.invariants.join(",")}]` : "",
	]
		.filter(Boolean)
		.join(" ");

async function run(): Promise<void> {
	const t0 = Date.now();
	const problems = coverageProblems();
	for (const p of problems) console.log(`FAIL coverage  ${p}`);
	const list = buildJobs();
	console.log(
		`quint-ci: tier ${tier}, ${list.length} checks${shard.n > 1 ? ` (shard ${shard.k}/${shard.n})` : ""}, ${jobs} jobs, seed ${seed}`
	);
	const work = async (j: Job): Promise<Result> => {
		const r = await exec(j.argv, { timeout: j.timeout, cwd: j.cwd, env: j.env });
		const { pass, why } = judge(j, r);
		console.log(`${pass ? "PASS" : "FAIL"} ${label(j)} ${why} ${r.ms}ms`);
		if (!pass)
			console.log(
				`     repro: ${Object.entries(j.env ?? {})
					.map(([k, v]) => `${k}='${v}' `)
					.join("")}${j.argv
					.map((a) => (/[\s|()^$]/.test(a) ? `'${a}'` : a))
					.join(" ")
					.replaceAll(repo + "/", "")}\n${(j.wrapper ?? "").replace(/^(?=.)/gm, "     > ")}${r.out
					.trim()
					.split("\n")
					.slice(-12)
					.map((l) => "     | " + l)
					.join("\n")}`
			);
		return {
			kind: j.kind,
			file: j.file,
			main: j.main,
			init: j.check?.init,
			step: j.check?.step,
			...(j.exclusive ? { exclusive: true } : {}),
			pass,
			why,
			ms: r.ms,
		};
	};
	const results = await scheduleJobs(list, { runJob: work, runPool: pool });
	const failed = results.filter((r) => !r.pass).length + problems.length;
	const cpu = results.reduce((s, r) => s + r.ms, 0);
	console.log(
		`\nquint-ci ${tier}${shard.n > 1 ? ` shard ${shard.k}/${shard.n}` : ""}: ${results.length} checks, ${failed} failed, wall ${((Date.now() - t0) / 1000).toFixed(0)}s, cpu-serial ${(cpu / 1000).toFixed(0)}s, jobs ${jobs}`
	);
	const json = opt("json");
	if (json) writeFileSync(json, JSON.stringify({ tier, jobs, seed, shard, problems, results }, null, 2) + "\n");
	process.exit(failed ? 1 : 0);
}

/**
 * Dispatch a Quint CLI command.
 * @param argv - Full Node argument vector.
 */
export async function main(argv: string[]): Promise<void> {
	({
		args,
		command,
		opt,
		repo,
		manifestPath,
		manifest,
		tier,
		filter,
		jobs,
		seed,
		shard,
		quint,
		apalacheVersion,
		scale,
		apalachePort,
		verifyDir,
	} = createCliContext(argv));
	if (command === "run") await run();
	else if (command === "list") {
		for (const j of buildJobs()) console.log(label(j));
	} else if (command === "coverage") {
		const problems = coverageProblems();
		for (const p of problems) console.log(p);
		console.log(
			problems.length
				? `${problems.length} coverage problems`
				: `all ${modelFiles().length} .qnt files are in the manifest`
		);
		process.exit(problems.length ? 1 : 0);
	} else if (command === "lint") {
		await lint();
	} else {
		console.error(
			"usage: quint-ci.mjs run|list|coverage|lint [--tier pr|nightly] [--jobs N] [--filter REGEX] [--shard K/N] [--json FILE]"
		);
		process.exit(2);
	}
}
