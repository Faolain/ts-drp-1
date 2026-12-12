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
import { decodeCanonical } from "@ts-drp/canonical";
import { observeCanonicalCalls } from "@ts-drp/canonical/instrumentation";
import { observeEd25519Verifications } from "@ts-drp/protocol-v3/instrumentation";
import { createHash } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { type Profiler, Session } from "node:inspector";
import { createRequire } from "node:module";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, expect, it } from "vitest";

import { installSqliteCountSeams } from "./fixtures/perf-counts/counts.js";
import { closeLongRooms, openLongRoom, type RoleEndpoint } from "./fixtures/track-m-apps/app-long-room.js";
import { installMoveTraceSink, type MoveTraceSpan } from "../packages/node/src/internal/move-trace.js";

const env = process.env;
const ENABLED = env.MOVE_TRACE === "1";
const LABEL = env.MOVE_TRACE_LABEL ?? "trace";
const OUT = path.resolve(env.MOVE_TRACE_OUT ?? "move-trace-out");
const STEADY = Number(env.MOVE_TRACE_STEADY ?? 4);
const ROLLOVERS = Number(env.MOVE_TRACE_ROLLOVERS ?? 2);
const VISIBLE_MS = Number(env.MOVE_TRACE_VISIBLE_MS ?? 15_000);
const COUNTS = env.MOVE_TRACE_COUNTS === "1";
const PROFILE = env.MOVE_TRACE_CPU_PROFILE;
// MOVE_TRACE_ATTRIBUTE=1 (with MOVE_TRACE_COUNTS=1): canonical encodes of the steady moves by repository call stack,
// per epoch and role (<label>-encode-sites.json), to find work that grows with room age.
const ATTRIBUTE = env.MOVE_TRACE_ATTRIBUTE === "1";
if (ATTRIBUTE) Error.stackTraceLimit = 60;
const sites = new Map<string, { calls: number; bytes: number }>();
const callSite = () => {
	const ours: string[] = [];
	for (const frame of (new Error().stack ?? "").split("\n").slice(3)) {
		const match = /at (?:async )?(?:(\S+) )?\(?.*?\/((?:packages|examples)\/[^:]+):(\d+)/u.exec(frame);
		if (match === null) continue;
		ours.push(`${match[1] ?? "<anon>"}@${match[2]?.replace(/^packages\//u, "")}:${match[3]}`);
		if (ours.length === 12) break;
	}
	return ours.join(" < ");
};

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
	/** The row that carried the move to the other peer when its own row never got there (a replacement). */
	replacedBy?: string;
}

it.skipIf(!ENABLED)(
	"per-move trace: each stage of a move, work vs waiting, at steady state and at the worst moments",
	async () => {
		mkdirSync(OUT, { recursive: true });
		const spans: MoveTraceSpan[] = [];
		const binds = new Map<string, string>();
		const instants: { name: string; ts: number; phase: string }[] = [];
		installMoveTraceSink({ span: (span) => spans.push(span), bind: (_peer, key, digest) => binds.set(key, digest) });
		// MOVE_TRACE_PRESENTATION=1: the overlay's events (fixture-wired), as zero-length spans keyed by the row digest.
		const presentationTally: Record<string, number> = {};
		Reflect.set(
			globalThis,
			"__moveTracePresentation",
			(role: number, event: { kind: string; entry: { source: string; vertexDigest?: string } }) => {
				const tally = `${event.kind}:${event.entry.source}:${role === 0 ? "creator" : "writer"}`;
				presentationTally[tally] = (presentationTally[tally] ?? 0) + 1;
				if (event.entry.vertexDigest === undefined) return;
				const now = performance.now();
				spans.push({
					peer: role === 0 ? "creator-overlay" : "writer-overlay",
					moves: [event.entry.vertexDigest],
					name: `overlay.${event.kind}`,
					kind: "cpu",
					on: event.entry.source,
					start: now,
					end: now,
				});
			}
		);
		// The creator maintenance quote's own diagnostics (warm hit, cold source prime, template compile), timestamped.
		const warmProof: string[] = [];
		const priorWarm = Reflect.get(globalThis, "__warmProofEvent");
		Reflect.set(globalThis, "__warmProofEvent", (event: Record<string, unknown>) => {
			warmProof.push(`${performance.now().toFixed(1)} ${JSON.stringify(event)}`);
			if (typeof priorWarm === "function") priorWarm(event);
		});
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
		restores.push(() => Reflect.set(globalThis, "__warmProofEvent", priorWarm));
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
				if (ATTRIBUTE && kind === "encode" && /steady/u.test(phase) && !/settle/u.test(phase)) {
					const site = `${phase.replace(/\.steady\d+/u, "")} | ${callSite()}`;
					const row = sites.get(site) ?? { calls: 0, bytes: 0 };
					row.calls += 1;
					row.bytes += byteLength;
					sites.set(site, row);
				}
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
			for (const prototype of [
				HashMD.prototype,
				Object.getPrototypeOf(createHash("sha256")) as Record<string, unknown>,
			]) {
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
		let profileStartedAt = 0;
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
			roles = await openLongRoom(
				{ app: "grid", host: "node", recipient: "writer", creatorLull: true, epochs: 1, moves: 1 },
				{
					...(process.env.MOVE_TRACE_PRESENTATION === "1"
						? {
								presentation: (index: 0 | 1, event: unknown) =>
									(Reflect.get(globalThis, "__moveTracePresentation") as (role: number, event: unknown) => void)(
										index,
										event
									),
							}
						: {}),
					// MOVE_TRACE_INGRESS=node: received rows take the DRPNode gossip route, as in production.
					...(process.env.MOVE_TRACE_INGRESS === "node" ? { ingressRoute: "node" as const } : {}),
				}
			);
			const { creator, recipient } = roles;
			const endpoint = (role: Role) => (role === "creator" ? creator : recipient);
			const other = (role: Role) => (role === "creator" ? recipient : creator);
			const cursor: Record<Role, number | null> = { creator: null, writer: null };
			const ordinals: Record<Role, number> = { creator: 0, writer: 0 };
			let epoch = 0;
			const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
			// Delivers every row `from` published since the last delivery to the other peer (arrival only). With
			// `again`, every published row the other peer has not accepted (the fixture's transport has no retained
			// history repair: a row dropped at a closing gate is otherwise never sent again).
			const deliver = async (from: Role, again = false): Promise<string[]> => {
				let rows = await endpoint(from).published(again ? null : cursor[from]);
				const last = rows.at(-1);
				if (last === undefined) return [];
				cursor[from] = Math.max(cursor[from] ?? -1, last.authorSequence);
				if (again) {
					const accepted = (await other(from).acceptedAt?.(rows.map((row) => row.digest))) ?? [];
					rows = rows.filter((_row, index) => accepted[index] === null || accepted[index] === undefined);
					if (rows.length === 0) return [];
				}
				const at = performance.now();
				await other(from).inject(rows);
				for (const row of rows)
					spans.push({
						peer: "harness",
						moves: [row.digest],
						name: "net.deliver",
						kind: "wait",
						on: again ? "harness-redelivery" : "harness-delivery",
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
				if (send && record.error === undefined) (record as { sent?: string[] }).sent = await deliver(role);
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
			// A steady move is waited until visible on the other peer (bounded), so its phase holds its whole path
			// (issue, delivery, the other peer's admission) and nothing of the next move's.
			const visibleOnOther = async (record: Issued) => {
				const digest = (record as { sent?: string[] }).sent?.at(-1);
				if (digest === undefined) return;
				const until = performance.now() + 3_000;
				while (performance.now() < until) {
					const [at] = (await other(record.role).acceptedAt?.([digest])) ?? [null];
					if (at !== null && at !== undefined) return;
					await sleep(1);
				}
			};
			const steady = async (prefix: string) => {
				for (let index = 0; index < STEADY; index++) {
					phase = `${prefix}.steady${index}.creator`;
					await visibleOnOther(await move("creator", phase));
					phase = `${prefix}.steady${index}.writer`;
					await visibleOnOther(await move("writer", phase));
					phase = `${prefix}.steady${index}.settle`;
					await sleep(20);
				}
			};
			if (session !== undefined) {
				session.connect();
				await post("Profiler.enable");
				await post("Profiler.setSamplingInterval", { interval: 250 });
				await post("Profiler.start");
				profileStartedAt = performance.now();
			}
			for (let roll = 0; roll < ROLLOVERS; roll++) {
				const prefix = `e${epoch}`;
				await steady(prefix);
				phase = `${prefix}.mid-lull`;
				await stage(`${prefix}.lull`, async () => {
					const lull = creator.lull();
					await Promise.all([
						move("writer", `${prefix}.mid-lull.writer`),
						move("creator", `${prefix}.mid-lull.creator`),
					]);
					return lull;
				});
				phase = `${prefix}.mid-seal`;
				const sealed = await stage(`${prefix}.seal`, async () => {
					const seal = creator.seal(epoch);
					await Promise.all([
						move("writer", `${prefix}.mid-seal.writer`),
						move("creator", `${prefix}.mid-seal.creator`),
					]);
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
				// The scheduled lull is requested right after the adoption and held until the next lifecycle admission
				// after the export: a creator move issued now meets it.
				phase = `${prefix}.post-adopt`;
				await sleep(5);
				await move("creator", `${prefix}.post-adopt.creator`);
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
				await deliver("creator", true);
				await deliver("writer", true);
			}
			await steady(`e${epoch}`);
			phase = "drain";
			// Late rows (held moves, re-offers) and visibility on the other peer, bounded.
			const deadline = performance.now() + VISIBLE_MS;
			let lastAgain = performance.now();
			for (;;) {
				const again = performance.now() - lastAgain > 1_000;
				if (again) lastAgain = performance.now();
				await deliver("creator", again);
				await deliver("writer", again);
				const pending = issued.filter((record) => record.error === undefined && record.visibleAt === undefined);
				for (const record of pending) {
					const digest = record.digest ?? undefined;
					if (digest === undefined) continue;
					const [at] = (await other(record.role).acceptedAt?.([digest])) ?? [null];
					if (at !== null && at !== undefined) record.visibleAt = at - performance.timeOrigin;
				}
				// Bind each recorded move to its digest (the issuer's first room.issue span at or after the call).
				resolveDigests();
				if (
					performance.now() > deadline ||
					pending.every((record) => record.visibleAt !== undefined && record.digest !== undefined)
				)
					break;
				await sleep(50);
			}
			// A move whose own row never became visible on the other peer (displaced at a seal, dropped at an install)
			// may have reached it as another row with the same operation (a replacement or a re-offer).
			const normalized = (value: unknown): string =>
				JSON.stringify(value, (_key, item: unknown) =>
					item !== null && typeof item === "object" && !Array.isArray(item) && !(item instanceof Uint8Array)
						? Object.fromEntries(Object.entries(item as Record<string, unknown>).sort(([a], [b]) => (a < b ? -1 : 1)))
						: item
				);
			for (const role of ["creator", "writer"] as const) {
				const rows = await endpoint(role).published(null);
				const operationOf = new Map<string, { author: string; operation: string }>();
				for (const row of rows) {
					const preimage = decodeCanonical(Buffer.from(row.preimage, "base64")) as {
						author: string;
						operation: unknown;
					};
					operationOf.set(row.digest, { author: preimage.author, operation: normalized(preimage.operation) });
				}
				const accepted =
					(await (
						other(role) as unknown as {
							acceptedVertices(): Promise<{ digest: string; author: string; operation: string }[]>;
						}
					).acceptedVertices()) ?? [];
				for (const record of issued) {
					if (record.role !== role || record.digest === undefined || record.visibleAt !== undefined) continue;
					const own = operationOf.get(record.digest);
					if (own === undefined) continue;
					const carrier = accepted.find(
						(vertex) =>
							vertex.digest !== record.digest &&
							vertex.author === own.author &&
							normalized(JSON.parse(vertex.operation) as unknown) === own.operation
					);
					if (carrier === undefined) continue;
					record.replacedBy = carrier.digest;
					const [at] = (await other(role).acceptedAt?.([carrier.digest])) ?? [null];
					if (at !== null && at !== undefined) record.visibleAt = at - performance.timeOrigin;
				}
			}
			if (session !== undefined) {
				const result = (await post("Profiler.stop")) as Profiler.StopReturnType;
				// startedAtMs: performance.now() right after Profiler.start, to place samples against span times.
				writeFileSync(PROFILE as string, JSON.stringify({ ...result.profile, startedAtMs: profileStartedAt }));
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
				const peer = issueSpans.find(
					(span) => span.start >= firstWriter.at - 0.001 && span.peer !== peerOf.get("creator")
				)?.peer;
				peerOf.set("writer", peer ?? "?");
			}
			const used = new Set<MoveTraceSpan>();
			for (const record of issued) {
				const span = issueSpans.find(
					(candidate) =>
						!used.has(candidate) && candidate.peer === peerOf.get(record.role) && candidate.start >= record.at - 0.001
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
					"issue->overlay(peer) ms",
					"peer outcome",
					"self time by target (ms, issuer+peer; top 5)",
					"process cpu ms: issuer plane issue / peer ingress",
				].join(" | ")
			);
			for (const record of issued) {
				const id = record.digest ?? (record as { key?: string }).key;
				const list = [
					...(id === undefined ? [] : (byMove.get(id) ?? [])),
					...(record.replacedBy === undefined
						? []
						: (byMove.get(record.replacedBy) ?? []).map((span) => ({ ...span, name: `[carrier] ${span.name}` }))),
				].sort((a, b) => a.start - b.start);
				const origin = list.find((span) => span.name === "room.issue")?.start ?? record.at;
				const issuePeer = (record as { peer?: string }).peer;
				const resolved = list.find((span) => span.name === "room.issue")?.end;
				const visible = list.find(
					(span) =>
						(span.name === "room.commit-visible" || span.name === "[carrier] room.commit-visible") &&
						span.peer !== issuePeer
				)?.end;
				const overlay = list.find((span) => span.name === "overlay.visible" && span.on === "remote-signed")?.end;
				const ingress = list.filter((span) => span.name === "live.ingress");
				const outcome =
					(ingress.map((span) => String(span.args?.outcome ?? "?")).join(",") || "-") +
					(record.replacedBy === undefined
						? ""
						: ` [carried by ${record.replacedBy.slice(0, 8)}: ${list
								.filter((span) => span.name === "[carrier] live.ingress")
								.map((span) => String(span.args?.outcome ?? "?"))
								.join(",")}]`);
				// Self time: a span's duration minus its direct children's (spans of the same peer it contains), so the
				// per-target totals below never count nested time twice. A container's self time is time no inner span
				// claims ("unattributed").
				const self = new Map<MoveTraceSpan, number>();
				for (const span of list) {
					const inside = list.filter(
						(other) =>
							other !== span &&
							other.peer === span.peer &&
							other.start >= span.start &&
							other.end <= span.end &&
							!(other.start === span.start && other.end === span.end && list.indexOf(other) < list.indexOf(span))
					);
					const direct = inside.filter(
						(child) =>
							!inside.some(
								(outer) =>
									outer !== child &&
									outer.start <= child.start &&
									outer.end >= child.end &&
									!(outer.start === child.start && outer.end === child.end && list.indexOf(outer) > list.indexOf(child))
							)
					);
					let covered = 0;
					let reach = span.start;
					for (const child of direct.sort((a, b) => a.start - b.start)) {
						const from = Math.max(child.start, reach);
						if (child.end > from) covered += child.end - from;
						reach = Math.max(reach, child.end);
					}
					self.set(span, Math.max(0, span.end - span.start - covered));
				}
				(record as { self?: Map<MoveTraceSpan, number> }).self = self;
				const waits = new Map<string, number>();
				let cpu = 0;
				let issuerCpu = 0;
				let peerCpu = 0;
				for (const span of list) {
					const base = span.name.replace("[carrier] ", "");
					const own = self.get(span) ?? 0;
					if (base === "live.issueLocal" && span.peer === issuePeer) issuerCpu += span.cpuMs ?? 0;
					if (base === "live.ingress" && span.peer !== issuePeer) peerCpu += span.cpuMs ?? 0;
					const container = ["room.issue", "live.ingress", "live.issueLocal", "room.issueLocal"].includes(base);
					const target = container ? "(unattributed)" : span.kind === "wait" ? (span.on ?? span.name) : undefined;
					if (target !== undefined) waits.set(target, (waits.get(target) ?? 0) + own);
					if (span.kind === "cpu" && !container) cpu += own;
				}
				waits.set(`cpu-spans`, cpu);
				const topWaits = [...waits.entries()]
					.sort((a, b) => b[1] - a[1])
					.slice(0, 5)
					.map(([on, ms]) => `${on} ${fmt(ms)}`)
					.join(", ");
				summary.push(
					[
						record.label,
						record.role,
						record.error === undefined
							? resolved === undefined
								? "?"
								: fmt(resolved - origin)
							: `ERR ${record.error.slice(0, 60)}`,
						visible === undefined ? "not visible" : fmt(visible - origin),
						overlay === undefined ? "-" : fmt(overlay - origin),
						outcome,
						topWaits || "-",
						`${fmt(issuerCpu)} / ${fmt(peerCpu)}`,
					].join(" | ")
				);
				lines.push(
					`\n## ${record.label} (${record.role}) ${id ?? "?"}${record.replacedBy === undefined ? "" : ` carried by ${record.replacedBy}`}${record.error === undefined ? "" : ` ERROR ${record.error}`}`
				);
				lines.push(
					"     +start      dur     self   cpuMs  peer     kind  stage                              on / args"
				);
				for (const span of list)
					lines.push(
						`${fmt(span.start - origin).padStart(10)} ${fmt(span.end - span.start).padStart(8)} ${fmt(self.get(span) ?? 0).padStart(8)} ${(span.cpuMs === undefined ? "" : fmt(span.cpuMs)).padStart(7)}  ${roleOf(span.peer).padEnd(8)} ${span.kind.padEnd(5)} ${span.name.padEnd(34)} ${span.on ?? ""}${span.args === undefined ? "" : ` ${JSON.stringify(span.args)}`}`
					);
			}
			for (const span of spans)
				if (span.name.startsWith("room.lull"))
					stages.push({ name: `  ${span.name}(${JSON.stringify(span.args)})`, start: span.start, end: span.end });
			stages.sort((a, b) => a.start - b.start);
			const stageLines = stages.map(
				(entry) =>
					`${fmt(entry.start - started).padStart(9)} ${entry.name.padEnd(20)} ${fmt(entry.end - entry.start).padStart(9)} ms${entry.error === undefined ? "" : ` ERROR ${entry.error}`}`
			);
			const header = [
				`# move trace ${LABEL}: ${issued.length} moves, ${spans.length} spans, ${((performance.now() - started) / 1000).toFixed(1)} s`,
				`# steady=${STEADY} rollovers=${ROLLOVERS} counts=${COUNTS} cpus=${env.MOVE_TRACE_CPUSET ?? "?"} throttle=${env.MOVE_TRACE_THROTTLE ?? "none"}`,
				"",
				`# presentation events: ${JSON.stringify(presentationTally)}`,
				"",
				"## transitions",
				...stageLines,
				"",
				"## moves (origin = room.issue entry on the issuer; visible = the other peer's room.commit-visible end)",
				...summary,
			];
			writeFileSync(
				path.join(OUT, `${LABEL}-waterfall.txt`),
				`${[...header, "", "# waterfalls", ...lines].join("\n")}\n`
			);
			writeFileSync(path.join(OUT, `${LABEL}-warm-proof.txt`), `${warmProof.join("\n")}\n`);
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
				events.push({
					ph: "i",
					s: "p",
					name: instant.name,
					ts: Math.round(instant.ts * 1000),
					pid: sqlitePid,
					tid: 1,
					args: { phase: instant.phase },
				});
			writeFileSync(
				path.join(OUT, `${LABEL}-trace.json`),
				JSON.stringify({ traceEvents: events, displayTimeUnit: "ms" })
			);
			if (ATTRIBUTE)
				writeFileSync(
					path.join(OUT, `${LABEL}-encode-sites.json`),
					JSON.stringify(
						[...sites.entries()].sort((a, b) => b[1].bytes - a[1].bytes).map(([site, row]) => ({ site, ...row })),
						null,
						1
					)
				);
			if (COUNTS) {
				const keys = [
					"sql.SELECT",
					"sql.beginRead",
					"sql.beginWrite",
					"rows",
					"canonical.encode",
					"canonical.encodeBytes",
					"canonical.decode",
					"hashedBytes",
					"verify",
				];
				const table = [`phase | ${keys.join(" | ")}`];
				for (const [name, row] of counts)
					if (/steady/u.test(name) && !/settle/u.test(name))
						table.push(`${name} | ${keys.map((key) => row[key] ?? 0).join(" | ")}`);
				writeFileSync(path.join(OUT, `${LABEL}-counts.txt`), `${table.join("\n")}\n`);
				const signs = new Map<string, number>();
				for (const span of spans)
					if (span.name === "live.issue.sign")
						for (const key of span.moves) signs.set(resolve(key), (signs.get(resolve(key)) ?? 0) + 1);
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
	},
	600_000
);
