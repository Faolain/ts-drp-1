#!/usr/bin/env node
// Runs the Quint formal models on every merge. The policy (which module, which init/step, which
// invariant must hold, which pre-fix variant must violate which invariant) lives in
// scripts/quint/manifest.json; this file only executes it.
//
//   node scripts/quint/quint-ci.mjs run [--tier pr|nightly] [--jobs N] [--filter REGEX] [--shard K/N] [--json FILE]
//   node scripts/quint/quint-ci.mjs list [--tier pr|nightly] [--filter REGEX] [--shard K/N]
//   node scripts/quint/quint-ci.mjs coverage
//   node scripts/quint/quint-ci.mjs lint [--jobs N] [--filter REGEX] [FILE.qnt ...]
//
// Tiers
//   pr       typecheck every .qnt; `quint test` (one sample, explicit --match of every `run`);
//            every pr-tier `hold`, `violate` and `witness` check (simulation, fixed seed).
//   nightly  the pr tier with each simulation's samples multiplied by `nightly.sampleScale`,
//            plus every check marked tier "nightly" (deeper `violate`s that need more samples,
//            Apalache `verify` at the model's recorded depth), plus the `external` runners.
//            A `verify` that names an `inductiveInvariant` also passes it as --inductive-invariant:
//            Apalache then checks that it holds initially, that every step preserves it, and that it
//            implies the `invariants`, i.e. at every depth rather than up to `maxSteps`.
//            A `verify` that names `jvmArgs` (e.g. "-Xmx12g") runs with JVM_ARGS set to it, on its own Apalache
//            endpoint, so the server quint starts for it gets that heap; every other check keeps the default.
//            Any check or external runner with `exclusive: true` (or `jvmArgs` requesting a heap > 4096 MiB,
//            unless `exclusive: false` is set) runs strictly alone after every concurrent simulator, external
//            runner, and default-heap verify job has exited, preventing OOM on 16 GB CI runners.
//
// A run fails when: a .qnt is missing from the manifest (or the manifest names a missing file);
// a file does not typecheck; a test fails or runs fewer tests than the module declares; a `hold`
// finds a violation or never reaches one of its witnesses; a `violate` does NOT violate its
// invariant (the pre-fix counterexample went stale, or the model drifted); a `verify` disagrees
// with its `expect`; an `external` exits non-zero; anything errors or times out.
//
// lint flags Quint's assignment-precedence trap, which silently turns a check vacuous: `x' = a and b`
// parses as `(x' = a) and b`, and likewise for `or`, `implies` and `iff`; and in `x' = if (c) a else b
// and d` the else branch swallows `and d`. It reads the parsed IR (quint parse --source-map) and the
// effects (quint typecheck) of every manifest file, so a split that spans lines is still caught, and
// it checks the source text between the operands, so a parenthesized right-hand side is not flagged.
// A reviewed, intentional case is allowed by a comment on the assignment's line, the operator's line,
// or the line above: `// quint-lint: allow-assign-conj (reason)` (or `allow-assign-else`). The
// fixtures in scripts/quint/lint-fixtures/ mark each line the lint must flag with
// `// quint-lint-expect: <rule>`; lint fails if the findings there differ from the marks.
//
// Every simulation is single-threaded (--n-threads 1) with a fixed seed, so a result reproduces
// with the printed command and --jobs is the only parallelism knob on one host.
//
// --shard K/N runs only the checks whose index in the tier's check list is K-1 modulo N, so N hosts
// (a CI matrix) together run every check exactly once with the same arguments: sharding changes where
// a check runs, never what it checks. Coverage problems are reported by every shard.
import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { cpus, tmpdir } from "node:os";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
export const EXCLUSIVE_HEAP_THRESHOLD_MIB = 4096;

export function parseJvmMaxHeapMiB(jvmArgs) {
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

export function isExclusiveEntry(entry) {
	if (entry?.exclusive === true) return true;
	if (entry?.exclusive === false) return false;
	const heapMiB = parseJvmMaxHeapMiB(entry?.jvmArgs);
	return heapMiB !== null && heapMiB > EXCLUSIVE_HEAP_THRESHOLD_MIB;
}

export async function scheduleJobs(list, { runJob, runPool }) {
	const exclusive = list.filter((j) => j.exclusive === true);
	const concurrent = list.filter((j) => j.exclusive !== true);
	const verifies = concurrent.filter((j) => j.kind === "verify");
	const pooled = concurrent.filter((j) => j.kind !== "verify");

	// quint verify talks to one Apalache server (it starts one on the endpoint if none is running), so
	// non-exclusive verify jobs run one at a time in their own lane, beside the pool.
	const lane = (async () => {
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

function createCliContext(argv) {
	const args = argv.slice(2);
	const command = args[0] && !args[0].startsWith("--") ? args[0] : "run";
	const opt = (name, fallback) => {
		const i = args.indexOf(`--${name}`);
		return i >= 0 && args[i + 1] !== undefined && !args[i + 1].startsWith("--") ? args[i + 1] : fallback;
	};
	const repo = resolve(opt("repo", resolve(here, "../..")));
	const manifestPath = resolve(opt("manifest", join(here, "manifest.json")));
	const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
	const tier = opt("tier", "pr");
	if (!["pr", "nightly"].includes(tier)) throw new Error(`unknown tier ${tier}`);
	const filter = new RegExp(opt("filter", "."));
	const jobs = Number(opt("jobs", Math.max(1, Math.min(4, Math.floor(cpus().length / 2)))));
	const seed = String(opt("seed", manifest.defaults.seed));
	const shard = (() => {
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
	let verifyCwd;
	const verifyDir = () => (verifyCwd ??= mkdtempSync(join(tmpdir(), "quint-verify-")));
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

let args,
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
	verifyDir;

// ---- model inventory --------------------------------------------------------------------------------
function walk(dir, out = []) {
	for (const name of readdirSync(dir)) {
		if (name === "node_modules" || name === "dist" || name.startsWith(".")) continue;
		const path = join(dir, name);
		if (statSync(path).isDirectory()) walk(path, out);
		else if (name.endsWith(".qnt")) out.push(relative(repo, path));
	}
	return out;
}
const modelFiles = () => walk(join(repo, "packages")).sort();

function coverageProblems() {
	const listed = new Map(manifest.files.map((e) => [e.file, e]));
	const problems = [];
	for (const file of modelFiles())
		if (!listed.has(file)) problems.push(`${file} is not in ${relative(repo, manifestPath)}`);
	for (const file of listed.keys())
		if (!existsSync(join(repo, file))) problems.push(`${relative(repo, manifestPath)} names missing ${file}`);
	for (const e of manifest.files) {
		const kinds = ["modules", "typecheckOnly", "delegated"].filter((k) => e[k] !== undefined);
		if (kinds.length !== 1) problems.push(`${e.file}: needs exactly one of modules / typecheckOnly / delegated`);
	}
	return problems;
}

// ---- process execution --------------------------------------------------------------------------------
function exec(argv, { timeout, cwd = repo, env = {} }) {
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

async function pool(items, worker) {
	const results = new Array(items.length);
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

const violatedIn = (out) => [...out.matchAll(/❌ (\w+)/g)].map((m) => m[1]);
const witnessCounts = (out) =>
	Object.fromEntries([...out.matchAll(/^(\w+) was witnessed in (\d+) trace/gm)].map((m) => [m[1], Number(m[2])]));
const escapeRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

// ---- job construction ---------------------------------------------------------------------------------
function inTier(check) {
	const t = check.tier ?? (check.kind === "verify" ? "nightly" : "pr");
	return t === "pr" || tier === "nightly";
}

function simArgv(file, mod, c) {
	const samples = Math.round((c.samples ?? manifest.defaults.samples) * (c.kind === "violate" ? 1 : scale));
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
	argv.push("--seed", seed, "--n-threads", "1", "--verbosity", "1");
	if (c.invariants?.length) argv.push("--invariants", ...c.invariants);
	if (c.witnesses?.length) argv.push("--witnesses", ...c.witnesses);
	return argv;
}

function buildJobs() {
	const list = [];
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
					const argv = [
						quint,
						"verify",
						join(repo, e.file),
						"--main",
						mod.main,
						"--init",
						c.init ?? "init",
						"--step",
						c.step ?? mod.step ?? "step",
						"--max-steps",
						String(c.maxSteps),
						"--invariant",
						c.invariants.join(","),
						...(c.inductiveInvariant ? ["--inductive-invariant", c.inductiveInvariant] : []),
						"--apalache-version",
						apalacheVersion,
						// A check with its own JVM options never reuses the shared endpoint's server (started with the default heap).
						"--server-endpoint",
						`localhost:${c.jvmArgs ? apalachePort + 1 : apalachePort}`,
					];
					list.push({
						kind: "verify",
						file: e.file,
						main: mod.main,
						check: c,
						argv,
						cwd: verifyDir(),
						timeout: c.timeoutMs ?? manifest.defaults.verifyTimeoutMs,
						...(exclusive ? { exclusive: true } : {}),
						...(c.jvmArgs ? { env: { JVM_ARGS: c.jvmArgs } } : {}),
					});
				} else {
					const exclusive = isExclusiveEntry(c);
					list.push({
						kind: c.kind,
						file: e.file,
						main: mod.main,
						check: c,
						argv: simArgv(e.file, mod, c),
						timeout: c.timeoutMs ?? timeout,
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
	return shard.n === 1 ? list : list.filter((_, i) => i % shard.n === shard.k - 1);
}

// ---- judgement ----------------------------------------------------------------------------------------
function judge(j, r) {
	if (r.timedOut) return { pass: false, why: `TIMEOUT after ${j.timeout} ms` };
	const violated = /\[violation\]|Invariant violated|error: Invariant/.test(r.out);
	switch (j.kind) {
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
			return { pass: false, why: `unknown check kind ${j.kind}` };
	}
}

// ---- precedence lint ----------------------------------------------------------------------------------
const CONNECTIVES = new Set(["and", "or", "implies", "iff"]);
const lintFixtureDir = join(here, "lint-fixtures");

// Source text with comments blanked out (same length, newlines kept), so gaps between operands can be read.
function stripComments(src) {
	return src.replace(/\/\*[\s\S]*?\*\/|\/\/[^\n]*/g, (m) => m.replace(/[^\n]/g, " "));
}

// Lints one file: returns findings in every source file the parse touched (imports included).
async function lintFile(file, tmp) {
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
	const source = (i) => {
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
	const span = (e) => map[e.id] && { src: source(map[e.id][0]), start: map[e.id][1], end: map[e.id][2] };
	// Does the expression assign state? Only a concrete state variable counts: a parameter's or a let's
	// effect carries an unconstrained `update` entity variable, yet it is a plain value.
	const concrete = (ent) =>
		ent?.kind === "concrete"
			? ent.stateVariables.length > 0
			: ent?.kind === "union"
				? ent.entities.some(concrete)
				: false;
	const updates = (e) => {
		const eff = tc.effects[e.id]?.effect;
		if (eff) return eff.kind === "concrete" && eff.components.some((c) => c.kind === "update" && concrete(c.entity));
		return JSON.stringify(e).includes('"opcode":"assign"');
	};
	// The operand that ends (or starts) textually next to a connective: descend through nested infix connectives.
	const rightmost = (e) =>
		e.kind === "app" && CONNECTIVES.has(e.opcode) && e.args.length ? rightmost(e.args.at(-1)) : e;
	const leftmost = (e) => (e.kind === "app" && CONNECTIVES.has(e.opcode) && e.args.length ? leftmost(e.args[0]) : e);
	// The code between two nodes, e.g. "and" for an infix split, "," for a block `and { ... }` element.
	const gap = (a, b) => {
		const sa = span(a),
			sb = span(b);
		if (!sa || !sb || sa.src !== sb.src) return undefined;
		return sa.src.code.slice(sa.end.index + 1, sb.start.index).replace(/\s+/g, "");
	};
	const findings = [];
	const report = (rule, assign, opNode, message) => {
		const s = span(assign);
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
	const visit = (e) => {
		if (!e || typeof e !== "object") return;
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

const allowed = (f) => {
	const re = new RegExp(`//\\s*quint-lint:\\s*allow-${f.rule}\\s*\\(\\s*[^)\\s][^)]*\\)`);
	return [f.line - 1, f.line, f.opLine].some((n) => n >= 1 && re.test(f.src.lines[n - 1] ?? ""));
};

async function lintFiles(files) {
	const tmp = mkdtempSync(join(tmpdir(), "quint-lint-"));
	const results = await pool(files, (f) => lintFile(f, tmp));
	const errors = results.filter((r) => r.error).map((r) => r.error);
	const seen = new Map();
	for (const r of results)
		for (const f of r.findings ?? []) seen.set(`${f.rule}:${f.path}:${f.line}:${f.col}:${f.opLine}`, f);
	const findings = [...seen.values()].sort((a, b) => a.path.localeCompare(b.path) || a.line - b.line || a.col - b.col);
	return { errors, findings };
}

// The lint's own regression check: on the fixtures, the flagged lines must be exactly the marked ones.
async function lintSelfTest() {
	if (!existsSync(lintFixtureDir)) return { problems: [], files: 0, expected: 0 };
	const files = readdirSync(lintFixtureDir)
		.filter((n) => n.endsWith(".qnt"))
		.map((n) => relative(repo, join(lintFixtureDir, n)));
	const { errors, findings } = await lintFiles(files);
	const problems = [...errors];
	const got = new Set(findings.filter((f) => !allowed(f)).map((f) => `${f.path}:${f.line}: ${f.rule}`));
	const want = new Set();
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

async function lint() {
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
const label = (j) =>
	[
		j.kind.padEnd(9),
		j.main ?? "",
		j.file,
		j.check?.step ? `step=${j.check.step}` : "",
		j.check?.init && j.check.init !== "init" ? j.check.init : "",
		j.check?.inductiveInvariant ? `inductive=${j.check.inductiveInvariant}` : "",
		j.check?.jvmArgs ? `jvm=${j.check.jvmArgs}` : "",
		j.exclusive ? "exclusive" : "",
		j.check?.invariants && j.kind !== "hold" ? `[${j.check.invariants.join(",")}]` : "",
	]
		.filter(Boolean)
		.join(" ");

async function run() {
	const t0 = Date.now();
	const problems = coverageProblems();
	for (const p of problems) console.log(`FAIL coverage  ${p}`);
	const list = buildJobs();
	console.log(
		`quint-ci: tier ${tier}, ${list.length} checks${shard.n > 1 ? ` (shard ${shard.k}/${shard.n})` : ""}, ${jobs} jobs, seed ${seed}`
	);
	const work = async (j) => {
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
					.replaceAll(repo + "/", "")}\n${r.out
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
	if (opt("json"))
		writeFileSync(opt("json"), JSON.stringify({ tier, jobs, seed, shard, problems, results }, null, 2) + "\n");
	process.exit(failed ? 1 : 0);
}

const isMain = process.argv[1] !== undefined && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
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
	} = createCliContext(process.argv));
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
