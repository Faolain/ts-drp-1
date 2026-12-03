/* eslint-disable @typescript-eslint/explicit-function-return-type -- Measurement harness; native capability inference. */
// Per-move trace (measurement only; runs only with MOVE_TRACE=1). Where does one move's time go, stage by stage,
// on the issuing peer and on the receiving peer, and which of it is the move's own work versus waiting behind
// something else?
//
// Scenario (Node SQLite host, Grid, the app's own settlement profile, creator + one Writer, harness rollover):
//   per epoch, MOVE_TRACE_STEADY rounds of one creator move then one Writer move, each delivered to the other peer
//   and waited until visible there; then the worst moments, each with moves issued while it runs:
//     mid-lull     creator.lull() running; one Writer and one creator move
//     mid-seal     creator.seal() running; one Writer move delivered to the creator, one creator move
//     mid-adopt    creator.adopt() running; one Writer move delivered to the creator
//     mid-install  Writer install of the successor running; one Writer move and one creator move delivered to it
//   MOVE_TRACE_ROLLOVERS rollovers (default 2), then MOVE_TRACE_STEADY final steady rounds.
// Delivery is the harness's (inject: arrival without joining acceptance, so a refused row never blocks the run).
// Every move is waited to visibility on the other peer for MOVE_TRACE_VISIBLE_MS (default 15 s), never failing.
//
// Spans come from the opt-in seam packages/node/src/internal/move-trace.ts (room.* in v3-room.ts, live.* in
// v3-live.ts); "net.deliver" is this harness. Each span is "cpu" (the move's own work) or "wait" (with `on`: what
// it waited behind). A move is keyed by its row digest (the issuer's local key is bound to it at issue).
//
// Output (MOVE_TRACE_OUT, default ./move-trace-out): <label>-waterfall.txt (per-move waterfall and summary table),
// <label>-trace.json (Chrome trace: open in https://ui.perfetto.dev; one process per peer, one track per move),
// <label>-spans.jsonl, and with MOVE_TRACE_COUNTS=1 per-phase counts of the steady moves (SQLite statements,
// transactions, rows, canonical encodes/decodes, bytes hashed, Ed25519 verifications, signatures) in
// <label>-counts.json. Count seams cost time: use them in a separate run from a timing run.
// MOVE_TRACE_CPU_PROFILE=<file> writes a V8 CPU profile of the whole scenario.
// MOVE_TRACE_LABEL names the run (default "trace").
import { observeCanonicalCalls } from "@ts-drp/canonical/instrumentation";
import { observeEd25519Verifications } from "@ts-drp/protocol-v3/instrumentation";
import { createHash } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { type Profiler, Session } from "node:inspector";
import { createRequire } from "node:module";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, expect, it } from "vitest";

import { installMoveTraceSink, type MoveTraceSpan } from "../packages/node/src/internal/move-trace.js";
import { installSqliteCountSeams } from "./fixtures/perf-counts/counts.js";
import { closeLongRooms, openLongRoom, type RoleEndpoint } from "./fixtures/track-m-apps/app-long-room.js";

const env = process.env;
const ENABLED = env.MOVE_TRACE === "1";
const LABEL = env.MOVE_TRACE_LABEL ?? "trace";
const OUT = path.resolve(env.MOVE_TRACE_OUT ?? "move-trace-out");
const STEADY = Number(env.MOVE_TRACE_STEADY ?? 4);
const ROLLOVERS = Number(env.MOVE_TRACE_ROLLOVERS ?? 2);
const VISIBLE_MS = Number(env.MOVE_TRACE_VISIBLE_MS ?? 15_000);
const COUNTS = env.MOVE_TRACE_COUNTS === "1";
const PROFILE = env.MOVE_TRACE_CPU_PROFILE;

afterEach(async () => {
	if (ENABLED) expect(await closeLongRooms()).toEqual([]);
});

type Role = "creator" | "writer";
interface Issued {
	readonly label: string;
	readonly role: Role;
	readonly at: number;
	digest?: string;
	issueMs?: number;
	error?: string;
	visibleAt?: number | null;
}

it.skipIf(!ENABLED)("per-move trace: each stage of a move, work vs waiting, at steady state and at the worst moments", async () => {
	mkdirSync(OUT, { recursive: true });
	const spans: MoveTraceSpan[] = [];
	const binds = new Map<string, string>();
	const instants: { name: string; ts: number; phase: string }[] = [];
	installMoveTraceSink({ span: (span) => spans.push(span), bind: (_peer, key, digest) => binds.set(key, digest) });
	// Counts by phase (MOVE_TRACE_COUNTS=1). SQLite transaction begins and ends are always recorded as instants.
	let phase = "setup";
	const counts = new Map<string, Record<string, number>>();
	const bump = (key: string, amount = 1) => {
		let row = counts.get(phase);
		if (row === undefined) counts.set(phase, (row = {}));
		row[key] = (row[key] ?? 0) + amount;
	};
	const restores: (() => void)[] = [];
	restores.push(() => installMoveTraceSink(undefined));
	restores.push(
		await installSqliteCountSeams((key) => {
			if (/^sql\.(begin|commit|rollback)/u.test(key)) instants.push({ name: key, ts: performance.now(), phase });
			if (COUNTS) bump(key);
		})
	);
	if (COUNTS) {
		const sqlite = (await import("node:sqlite")) as unknown as Record<string, { prototype: Record<string, unknown> }>;
		for (const method of ["get", "all"]) {
			const target = (sqlite.StatementSync as { prototype: Record<string, unknown> }).prototype;
			const original = target[method] as (...values: unknown[]) => unknown;
			target[method] = function (this: object, ...args: unknown[]) {
				const result = original.apply(this, args);
				if (method === "get" && result !== undefined) bump("rows");
				else if (method === "all") bump("rows", (result as unknown[]).length);
				return result;
			};
			restores.push(() => {
				target[method] = original;
			});
		}
		observeCanonicalCalls((kind, byteLength) => {
			bump(`canonical.${kind}`);
			bump(`canonical.${kind}Bytes`, byteLength);
		});
		restores.push(() => observeCanonicalCalls(undefined));
		const distVerifications = (
			(await import(path.resolve(import.meta.dirname, "../packages/protocol-v3/dist/src/instrumentation.js"))) as {
				observeEd25519Verifications: typeof observeEd25519Verifications;
			}
		).observeEd25519Verifications;
		for (const observe of [observeEd25519Verifications, distVerifications]) {
			observe((outcome) => bump(outcome === "computed" ? "verify" : "verifyMemo"));
			restores.push(() => observe(undefined));
		}
		const nobleMd = createRequire(new URL("../packages/canonical/package.json", import.meta.url)).resolve(
			"@noble/hashes/_md"
		);
		const { HashMD } = (await import(pathToFileURL(path.join(path.dirname(nobleMd), "esm/_md.js")).href)) as {
			HashMD: { prototype: Record<string, unknown> };
		};
		for (const prototype of [HashMD.prototype, Object.getPrototypeOf(createHash("sha256")) as Record<string, unknown>]) {
			const update = prototype.update as (this: unknown, data: unknown, ...rest: unknown[]) => unknown;
			prototype.update = function (this: unknown, data: unknown, ...rest: unknown[]) {
				bump("hashUpdates");
				bump("hashedBytes", typeof data === "string" ? Buffer.byteLength(data) : (data as Uint8Array).byteLength);
				return update.call(this, data, ...rest);
			};
			restores.push(() => {
				prototype.update = update;
			});
		}
	}
	const session = PROFILE === undefined ? undefined : new Session();
	const post = (method: string, params?: object): Promise<unknown> =>
		new Promise<unknown>((resolve, reject) =>
			(session as Session).post(method as never, params as never, (error: unknown, result: unknown) =>
				error ? reject(error as Error) : resolve(result)
			)
		);

	const issued: Issued[] = [];
	const stages: { name: string; start: number; end: number; error?: string }[] = [];
	const errors: string[] = [];
	let roles: { creator: RoleEndpoint; recipient: RoleEndpoint; restore(): void } | undefined;
	const started = performance.now();
	try {
		roles = await openLongRoom({ app: "grid", host: "node", recipient: "writer", creatorLull: true, epochs: 1, moves: 1 });
		const { creator, recipient } = roles;
		const endpoint = (role: Role) => (role === "creator" ? creator : recipient);
		const other = (role: Role) => (role === "creator" ? recipient : creator);
		const cursor: Record<Role, number | null> = { creator: null, writer: null };
		const ordinals: Record<Role, number> = { creator: 0, writer: 0 };
		let epoch = 0;
		const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
		// Delivers every row `from` published since the last delivery to the other peer (arrival only).
		const deliver = async (from: Role): Promise<string[]> => {
			const rows = await endpoint(from).published(cursor[from]);
			const last = rows.at(-1);
			if (last === undefined) return [];
			cursor[from] = last.authorSequence;
			const at = performance.now();
			await other(from).inject(rows);
			for (const row of rows)
				spans.push({
					peer: "harness",
					moves: [row.digest],
					name: "net.deliver",
					kind: "wait",
					on: "harness-delivery",
					start: at,
					end: performance.now(),
				});
			return rows.map((row) => row.digest);
		};
		// One move: issue, then (unless told not to) deliver its row. Never throws; the outcome is recorded.
		const move = async (role: Role, label: string, send = true): Promise<Issued> => {
			const record: Issued = { label, role, at: performance.now() };
			issued.push(record);
			try {
				record.issueMs = await endpoint(role).issue(epoch, ordinals[role]++);
			} catch (error) {
				record.error = error instanceof Error ? `${error.name}: ${error.message}`.slice(0, 200) : String(error);
			}
			if (send && record.error === undefined) await deliver(role);
			return record;
		};
		const stage = async <Result>(name: string, work: () => Promise<Result>): Promise<Result | undefined> => {
			const start = performance.now();
			try {
				const result = await work();
				stages.push({ name, start, end: performance.now() });
				return result;
			} catch (error) {
				const text = error instanceof Error ? error.message.slice(0, 300) : String(error);
				stages.push({ name, start, end: performance.now(), error: text });
				errors.push(`${name}: ${text}`);
				return undefined;
			}
		};
		const steady = async (prefix: string) => {
			for (let index = 0; index < STEADY; index++) {
				phase = `${prefix}.steady${index}.creator`;
				await move("creator", phase);
				phase = `${prefix}.steady${index}.writer`;
				await move("writer", phase);
				phase = `${prefix}.steady${index}.settle`;
				await sleep(20);
			}
		};
		if (session !== undefined) {
			session.connect();
			await post("Profiler.enable");
			await post("Profiler.setSamplingInterval", { interval: 250 });
			await post("Profiler.start");
		}
		for (let roll = 0; roll < ROLLOVERS; roll++) {
			const prefix = `e${epoch}`;
			await steady(prefix);
			phase = `${prefix}.mid-lull`;
			await stage(`${prefix}.lull`, async () => {
				const lull = creator.lull();
				await Promise.all([move("writer", `${prefix}.mid-lull.writer`), move("creator", `${prefix}.mid-lull.creator`)]);
				return lull;
			});
			phase = `${prefix}.mid-seal`;
			const sealed = await stage(`${prefix}.seal`, async () => {
				const seal = creator.seal(epoch);
				await Promise.all([move("writer", `${prefix}.mid-seal.writer`), move("creator", `${prefix}.mid-seal.creator`)]);
				return seal;
			});
			if (sealed === undefined) break;
			phase = `${prefix}.mid-adopt`;
			const adopted = await stage(`${prefix}.adopt`, async () => {
				const adopt = creator.adopt();
				await move("writer", `${prefix}.mid-adopt.writer`);
				return adopt;
			});
			if (adopted === undefined) break;
			phase = `${prefix}.export`;
			const exported = await stage(`${prefix}.export`, () => creator.exportOffer());
			if (exported === undefined) break;
			phase = `${prefix}.mid-install`;
			let held: Promise<Issued> | undefined;
			const installed = await stage(`${prefix}.install`, async () => {
				const install = recipient.install(exported.offer);
				// The Writer's own move during its install is held by the room until the install ends.
				held = move("writer", `${prefix}.mid-install.writer`);
				await sleep(1);
				await move("creator", `${prefix}.mid-install.creator`);
				return install;
			});
			epoch += 1;
			await stage(`${prefix}.held-moves`, async () => held);
			if (installed === undefined) break;
			phase = `e${epoch}.catch-up`;
			await deliver("creator");
			await deliver("writer");
		}
		await steady(`e${epoch}`);
		phase = "drain";
		// Late rows (held moves, re-offers) and visibility on the other peer, bounded.
		const deadline = performance.now() + VISIBLE_MS;
		for (;;) {
			await deliver("creator");
			await deliver("writer");
			const pending = issued.filter((record) => record.error === undefined && record.visibleAt === undefined);
			for (const record of pending) {
				const digest = record.digest ?? undefined;
				if (digest === undefined) continue;
				const [at] = (await other(record.role).acceptedAt?.([digest])) ?? [null];
				if (at !== null && at !== undefined) record.visibleAt = at - performance.timeOrigin;
			}
			// Bind each recorded move to its digest (the issuer's first room.issue span at or after the call).
			resolveDigests();
			if (performance.now() > deadline || pending.every((record) => record.visibleAt !== undefined && record.digest !== undefined))
				break;
			await sleep(50);
		}
		if (session !== undefined) {
			const result = (await post("Profiler.stop")) as Profiler.StopReturnType;
			writeFileSync(PROFILE as string, JSON.stringify(result.profile));
			session.disconnect();
		}
		await recipient.close();
		await creator.close();
	} finally {
		roles?.restore();
		for (const restore of restores.reverse()) restore();
	}
	resolveDigests();
	writeOutputs();

	// The issuing peer's local key of a recorded move: its first room.issue span on that role's peer at or after the
	// harness call. Peers are learned from the first steady moves (creator first).
	function resolveDigests() {
		const issueSpans = spans.filter((span) => span.name === "room.issue").sort((a, b) => a.start - b.start);
		const peerOf = new Map<Role, string>();
		const first = issued.find((record) => record.role === "creator");
		const firstWriter = issued.find((record) => record.role === "writer");
		const peerAfter = (at: number) => issueSpans.find((span) => span.start >= at - 0.001)?.peer;
		if (first !== undefined) peerOf.set("creator", peerAfter(first.at) ?? "?");
		if (firstWriter !== undefined) {
			const peer = issueSpans.find((span) => span.start >= firstWriter.at - 0.001 && span.peer !== peerOf.get("creator"))?.peer;
			peerOf.set("writer", peer ?? "?");
		}
		const used = new Set<MoveTraceSpan>();
		for (const record of issued) {
			const span = issueSpans.find(
				(candidate) => !used.has(candidate) && candidate.peer === peerOf.get(record.role) && candidate.start >= record.at - 0.001
			);
			if (span === undefined) continue;
			used.add(span);
			const key = span.moves[0];
			if (key !== undefined) record.digest = binds.get(key) ?? record.digest;
			(record as { key?: string }).key = key;
			(record as { peer?: string }).peer = span.peer;
		}
	}

	function writeOutputs() {
		const resolve = (key: string) => binds.get(key) ?? key;
		const byMove = new Map<string, MoveTraceSpan[]>();
		for (const span of spans)
			for (const key of span.moves) {
				const id = resolve(key);
				let list = byMove.get(id);
				if (list === undefined) byMove.set(id, (list = []));
				list.push(span);
			}
		const labelOf = new Map<string, Issued>();
		for (const record of issued) {
			const id = record.digest ?? (record as { key?: string }).key;
			if (id !== undefined) labelOf.set(id, record);
		}
		const peerRole = new Map<string, string>();
		for (const record of issued) {
			const peer = (record as { peer?: string }).peer;
			if (peer !== undefined) peerRole.set(peer, record.role);
		}
		const roleOf = (peer: string) => peerRole.get(peer) ?? peer;
		const lines: string[] = [];
		const summary: string[] = [];
		const fmt = (value: number) => value.toFixed(value < 10 ? 2 : 1);
		summary.push(
			[
				"move",
				"issuer",
				"issue->resolved ms",
				"issue->visible(peer) ms",
				"peer outcome",
				"waits by target (ms, issuer+peer)",
				"cpu spans ms",
			].join(" | ")
		);
		for (const record of issued) {
			const id = record.digest ?? (record as { key?: string }).key;
			const list = (id === undefined ? [] : (byMove.get(id) ?? [])).slice().sort((a, b) => a.start - b.start);
			const origin = list.find((span) => span.name === "room.issue")?.start ?? record.at;
			const issuePeer = (record as { peer?: string }).peer;
			const resolved = list.find((span) => span.name === "room.issue")?.end;
			const visible = list.find((span) => span.name === "room.commit-visible" && span.peer !== issuePeer)?.end;
			const ingress = list.filter((span) => span.name === "live.ingress");
			const outcome = ingress.map((span) => String(span.args?.outcome ?? "?")).join(",") || "-";
			const waits = new Map<string, number>();
			let cpu = 0;
			for (const span of list) {
				if (span.name === "room.issue" || span.name === "live.ingress" || span.name === "live.issueLocal") continue;
				if (span.kind === "wait" && span.on !== undefined && span.on !== "live-plane")
					waits.set(span.on, (waits.get(span.on) ?? 0) + (span.end - span.start));
				if (span.kind === "cpu") cpu += span.end - span.start;
			}
			const topWaits = [...waits.entries()]
				.sort((a, b) => b[1] - a[1])
				.slice(0, 4)
				.map(([on, ms]) => `${on} ${fmt(ms)}`)
				.join(", ");
			summary.push(
				[
					record.label,
					record.role,
					record.error === undefined ? (resolved === undefined ? "?" : fmt(resolved - origin)) : `ERR ${record.error.slice(0, 60)}`,
					visible === undefined ? "not visible" : fmt(visible - origin),
					outcome,
					topWaits || "-",
					fmt(cpu),
				].join(" | ")
			);
			lines.push(`\n## ${record.label} (${record.role}) ${id ?? "?"}${record.error === undefined ? "" : ` ERROR ${record.error}`}`);
			lines.push("     +start      dur   cpuMs  peer     kind  stage                              on / args");
			for (const span of list)
				lines.push(
					`${fmt(span.start - origin).padStart(10)} ${fmt(span.end - span.start).padStart(8)} ${(span.cpuMs === undefined ? "" : fmt(span.cpuMs)).padStart(7)}  ${roleOf(span.peer).padEnd(8)} ${span.kind.padEnd(5)} ${span.name.padEnd(34)} ${span.on ?? ""}${span.args === undefined ? "" : ` ${JSON.stringify(span.args)}`}`
				);
		}
		const stageLines = stages.map(
			(entry) => `${entry.name.padEnd(20)} ${fmt(entry.end - entry.start).padStart(9)} ms${entry.error === undefined ? "" : ` ERROR ${entry.error}`}`
		);
		const header = [
			`# move trace ${LABEL}: ${issued.length} moves, ${spans.length} spans, ${((performance.now() - started) / 1000).toFixed(1)} s`,
			`# steady=${STEADY} rollovers=${ROLLOVERS} counts=${COUNTS} cpus=${env.MOVE_TRACE_CPUSET ?? "?"} throttle=${env.MOVE_TRACE_THROTTLE ?? "none"}`,
			"",
			"## transitions",
			...stageLines,
			"",
			"## moves (origin = room.issue entry on the issuer; visible = the other peer's room.commit-visible end)",
			...summary,
		];
		writeFileSync(path.join(OUT, `${LABEL}-waterfall.txt`), `${[...header, "", "# waterfalls", ...lines].join("\n")}\n`);
		writeFileSync(path.join(OUT, `${LABEL}-spans.jsonl`), spans.map((span) => JSON.stringify(span)).join("\n"));
		// Chrome trace: pid per peer, tid per move.
		const pids = new Map<string, number>();
		const tids = new Map<string, number>();
		const events: Record<string, unknown>[] = [];
		const pidOf = (peer: string) => {
			let pid = pids.get(peer);
			if (pid === undefined) {
				pids.set(peer, (pid = pids.size + 1));
				events.push({ ph: "M", name: "process_name", pid, args: { name: roleOf(peer) } });
			}
			return pid;
		};
		const tidOf = (pid: number, id: string) => {
			const name = labelOf.get(id)?.label ?? `move ${id.slice(0, 10)}`;
			const key = `${pid}:${id}`;
			let tid = tids.get(key);
			if (tid === undefined) {
				tids.set(key, (tid = tids.size + 1));
				events.push({ ph: "M", name: "thread_name", pid, tid, args: { name } });
			}
			return tid;
		};
		for (const span of spans)
			for (const key of span.moves) {
				const id = resolve(key);
				const pid = pidOf(span.peer);
				events.push({
					ph: "X",
					name: span.name,
					cat: span.on === undefined ? span.kind : `${span.kind}:${span.on}`,
					ts: Math.round(span.start * 1000),
					dur: Math.max(1, Math.round((span.end - span.start) * 1000)),
					pid,
					tid: tidOf(pid, id),
					args: { move: id, on: span.on, cpuMs: span.cpuMs, ...span.args },
				});
			}
		const harnessPid = pidOf("transitions");
		for (const entry of stages)
			events.push({
				ph: "X",
				name: entry.name,
				cat: "transition",
				ts: Math.round(entry.start * 1000),
				dur: Math.max(1, Math.round((entry.end - entry.start) * 1000)),
				pid: harnessPid,
				tid: 1,
				args: entry.error === undefined ? {} : { error: entry.error },
			});
		const sqlitePid = pidOf("sqlite");
		for (const instant of instants)
			events.push({ ph: "i", s: "p", name: instant.name, ts: Math.round(instant.ts * 1000), pid: sqlitePid, tid: 1, args: { phase: instant.phase } });
		writeFileSync(path.join(OUT, `${LABEL}-trace.json`), JSON.stringify({ traceEvents: events, displayTimeUnit: "ms" }));
		if (COUNTS) {
			const signs = new Map<string, number>();
			for (const span of spans) if (span.name === "live.issue.sign") for (const key of span.moves) signs.set(resolve(key), (signs.get(resolve(key)) ?? 0) + 1);
			writeFileSync(
				path.join(OUT, `${LABEL}-counts.json`),
				JSON.stringify(
					{
						phases: Object.fromEntries(counts),
						signaturesPerMove: Object.fromEntries([...signs].map(([id, n]) => [labelOf.get(id)?.label ?? id, n])),
					},
					null,
					1
				)
			);
		}
		console.info(`MOVE_TRACE ${LABEL} ${OUT} moves=${issued.length} spans=${spans.length} errors=${errors.length}`);
		for (const line of header) console.info(line);
	}
}, 600_000);
