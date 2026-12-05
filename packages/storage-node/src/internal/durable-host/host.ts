/**
 * The durable host, JS-thread side (durability E, decision row 200).
 *
 * A store opened through the host lives in the durable worker; the JS thread holds a mirror of its
 * frozen facade whose methods post one message each and resolve with the worker's reply, so the
 * JS thread never runs a SQLite statement or an fsync for it. An operation resolves only after the
 * worker's store resolved it, which for a mutating operation is after its FULL COMMIT returned:
 * acknowledged means durable, exactly as before (the model's `ackedDurable`).
 *
 * Synchronous members the stores expose cannot wait for a reply, so the worker captures them when
 * it delivers their owner and the JS side answers them locally:
 * - a control read's `readExactCanonicalRows()` answers the rows captured at delivery while the
 *   read is unused; from the moment a call on the read is posted until its reply says otherwise it
 *   refuses ("retirement-released"), so it never answers rows the worker's read would refuse;
 * - `readRetirementImage.captureCurrentProbe(observation)` answers, once, the probe the worker
 *   captured for that exact delivered observation, after checking the observation is unchanged;
 *   otherwise undefined ("unavailable optimisation", never current truth). The probe's own
 *   `checkCurrent` rechecks the native lease in the worker.
 * - route A (row 201, formal/durable-hold-mirror.qnt): a read reservation's `check()` is answered here, as
 *   success, while its grant stands. The worker grants a hold with the acquisition's reply when the hold's first
 *   check (run inside acquire) proved it in its open native transaction, and pushes "unhold" at the hold's first
 *   state-changing event, before any later reply. The grant is dropped synchronously when this thread calls the
 *   hold's release or its store's close (the inline store revoked synchronously there), on "unhold", and on worker
 *   death. Every other check is posted, so every failure keeps its exact native error.
 *
 * Worker death (crash, OOM, terminate) rejects every pending operation with
 * DurableHostUnknownOutcomeError and poisons every store of that worker: its outcome is unknown,
 * and the room resolves it by operation identity on reopen (a journal append is idempotent by its
 * vertex digest), never by assuming either outcome.
 */
import { randomUUID } from "node:crypto";
import { createRequire } from "node:module";
import { pathToFileURL } from "node:url";
import { Worker } from "node:worker_threads";

import { backgroundSliceTurn } from "../host-slice.js";
import { deepDiagnosticStack } from "../native-read-reservation.js";
import { decodeImage, encodeImage, type Image } from "./codec.js";
import {
	DURABLE_HOST_PROTOCOL,
	DURABLE_WORKER_SPECIFIER,
	type DurableFamily,
	type DurableFaultPoint,
	type DurableSqlFaultRule,
	type DurableSqlMethod,
	type HostMessage,
	type WorkerMessage,
} from "./protocol.js";

/** An operation whose outcome is unknown: the worker died before replying. */
export class DurableHostUnknownOutcomeError extends Error {
	readonly code = "DURABLE_HOST_UNKNOWN_OUTCOME";
	/**
	 *
	 */
	constructor(readonly reason: string) {
		super(`DURABLE_HOST_UNKNOWN_OUTCOME: ${reason}`);
		this.name = "DurableHostUnknownOutcomeError";
	}
}

/** G21: operations in flight per host. A full queue refuses; it never grows. */
export const DURABLE_HOST_MAX_IN_FLIGHT = 4096;

type ReplyMessage = Extract<WorkerMessage, { t: "reply" }>;
type Pending = {
	readonly resolve: (value: unknown) => void;
	readonly reject: (error: unknown) => void;
	readonly rows: RowsState | undefined;
};
type MirrorEntry = { readonly ref: WeakRef<Function>; received: number; reported: boolean };
type RowsState = { inflight: number; alive: boolean };

let testControls = false;
const opStatsOn = process.env.TS_DRP_DURABLE_OPSTATS === "1" || process.env.TS_DRP_DURABLE_TRACE === "1";
// Measurement only (TS_DRP_DURABLE_TRACE=1): one record per call (member, absolute post, worker start and end,
// reply-taken times, calls in flight at post, the caller's first frame outside storage-node, the test's phase label).
const traceOn = process.env.TS_DRP_DURABLE_TRACE === "1";
/** One traced durable call (TS_DRP_DURABLE_TRACE=1, measurement only). */
export type DurableTraceRecord = {
	id: number;
	op?: string;
	post: number;
	ws?: number;
	we?: number;
	recv?: number;
	inflight: number;
	phase: string;
	site: string;
	stack?: string;
	/** The store (its open call's id) whose member was called. */
	store?: number;
	/** Open calls: the store's file name. */
	file?: string;
};
const traceRecords: DurableTraceRecord[] = [];
const traceById = new Map<number, DurableTraceRecord>();
/**
 * Measurement seam: takes (and clears) the trace records collected so far.
 * @returns The records in posting order.
 */
export function takeDurableTrace(): DurableTraceRecord[] {
	const taken = traceRecords.splice(0);
	traceById.clear();
	return taken;
}
function traceSite(): Readonly<{ site: string; stack: string }> {
	const limit = Error.stackTraceLimit;
	Error.stackTraceLimit = 40;
	const stack = new Error().stack ?? "";
	Error.stackTraceLimit = limit;
	const frames: string[] = [];
	for (const line of stack.split("\n").slice(1)) {
		if (line.includes("/durable-host/") || line.includes("node:internal")) continue;
		const match = /at (?:async )?(?:(\S+) )?\(?.*?\/((?:packages|tests)\/[^:]+):(\d+)/u.exec(line);
		if (match === null) continue;
		frames.push(`${match[1] ?? "<anon>"}@${match[2]?.replace(/^packages\//u, "")}:${match[3]}`);
		if (frames.length === 14) break;
	}
	const site = frames.find((frame) => !frame.includes("storage-node/src/")) ?? frames[0] ?? "?";
	return { site, stack: frames.join(" < ") };
}
// Diagnostics only: the JS stack of every durable call, printed when the worker reports a long-parked writer.
const debugWaits = process.env.TS_DRP_DURABLE_DEBUG_WAITS === "1" || process.env.TS_DRP_DURABLE_DEBUG_WAITS === "2";
const debugStacks = new Map<number, string>();
let current: DurableHost | undefined;

/** One SQL call on a durable worker connection (observeDurableWorkerSql). */
export type DurableWorkerSqlEvent = Readonly<{
	/** The worker connection, stable for its life (0: a statement whose connection was not seen prepared). */
	connection: number;
	/** The connection's file (DatabaseSync.location()). */
	location: string | null;
	/** "row" is one step of an iterated statement, reported after its "iterate". */
	method: DurableSqlMethod;
	sql: string;
	/** Rows returned: all() its length, get() 0 or 1, row 1, otherwise 0. */
	rows: number;
	/** The JS stack of the durable call the statement ran under, recorded when that call was posted. */
	stack: string | undefined;
}>;
let sqlListener: ((event: DurableWorkerSqlEvent) => void) | undefined;
// The JS stack of each posted call while the statement observer is on (its events carry the call id).
const sqlCallStacks = new Map<number, string>();

/**
 * Test seam only (test-instrumentation.ts): reports every SQL call the durable worker's connections make, in the
 * order the worker made them, each with the JS stack of the call it ran under, so a test that counted or
 * attributed a store's statements through node:sqlite seams on this thread keeps that contract now that the store
 * runs in the worker. A statement's event is delivered before its operation's reply. Requires a worker spawned with
 * test controls: call enableDurableHostTestControls() (or this) before the first durable store opens.
 * @param listener - Receives each event; undefined stops observing.
 */
export async function observeDurableWorkerSql(
	listener: ((event: DurableWorkerSqlEvent) => void) | undefined
): Promise<void> {
	if (listener !== undefined) testControls = true;
	sqlListener = listener;
	if (listener === undefined) sqlCallStacks.clear();
	const target = current;
	if (target === undefined || target.dead !== undefined) return; // a later worker starts observing at spawn
	await target.ready;
	if (!target.testControls)
		throw new TypeError("DURABLE_HOST_TEST_CONTROLS_DISABLED: the worker was spawned without test controls");
	target.observe(listener !== undefined);
}

let sqlFaultListener: (() => void) | undefined;

/**
 * Test seam only (test-instrumentation.ts): the worker-side counterpart of a node:sqlite fault spy on this thread.
 * While armed, every statement call on a worker connection that matches `rule` throws `rule.message` instead of
 * running, and `onFault` is called (in order, before the failed operation's reply). Applies to the current worker
 * only. Requires test controls (enableDurableHostTestControls before the first durable store opens).
 * @param rule - The statements to fail; undefined clears the fault.
 * @param onFault - Called for each failed statement.
 */
export async function faultDurableWorkerSql(rule: DurableSqlFaultRule | undefined, onFault?: () => void): Promise<void> {
	const target = current;
	if (target === undefined || target.dead !== undefined) throw new TypeError("DURABLE_HOST_NOT_RUNNING");
	await target.ready;
	if (!target.testControls)
		throw new TypeError("DURABLE_HOST_TEST_CONTROLS_DISABLED: the worker was spawned without test controls");
	sqlFaultListener = rule === undefined ? undefined : onFault;
	// One ordered port: the worker reads the rule before any call posted after this returns.
	target.faultSql(rule ?? null);
}

/** Test seam only (test-instrumentation.ts): later spawned workers accept fault arming. */
export function enableDurableHostTestControls(): void {
	testControls = true;
}

/** One COMMIT a durable worker connection returned: the file, the COMMIT and the BEGIN that opened it. */
export type DurableWorkerCommit = Readonly<{ location: string | null; sql: string; begin: string | undefined }>;
// [0] commits the worker posted, [1] commits this thread answered, [2] the event's byte length; bytes from 16.
const COMMIT_EVENT_BYTES = 16_384;
let commitWatch: ((commit: DurableWorkerCommit) => void) | undefined;
let commitShared: SharedArrayBuffer | undefined;

/**
 * Test seam only (test-instrumentation.ts), for crash tests whose kill point is a store commit that now
 * returns on the durable worker. Later spawned workers pause right after every COMMIT a connection returns
 * (before the operation settles, before its reply, before any next statement) until `watch` ran on this
 * thread with that commit. `watch` runs when the worker's notice arrives, or earlier, at
 * `takeDurableWorkerCommit()`, which a test's own node:sqlite hook calls before this thread runs a
 * statement, so commits of both threads reach the test in their true order. A `watch` that kills the
 * process (SIGKILL) kills it at exactly that commit; otherwise the worker resumes.
 * @param watch - Called once per worker commit, in commit order.
 */
export function watchDurableWorkerCommits(watch: (commit: DurableWorkerCommit) => void): void {
	testControls = true;
	commitWatch = watch;
	commitShared ??= new SharedArrayBuffer(16 + COMMIT_EVENT_BYTES);
}

/** Test seam only: runs the commit watch for a commit the worker is paused at, if any (see above). */
let takingCommit = false;
/**
 *
 */
export function takeDurableWorkerCommit(): void {
	// The watch's own native statements (its hook calls this again) never re-enter it.
	if (commitShared === undefined || commitWatch === undefined || takingCommit) return;
	const state = new Int32Array(commitShared, 0, 4);
	const posted = Atomics.load(state, 0);
	if (posted === Atomics.load(state, 1)) return;
	const length = Atomics.load(state, 2);
	const commit = JSON.parse(
		new TextDecoder().decode(new Uint8Array(commitShared, 16, length).slice())
	) as DurableWorkerCommit;
	takingCommit = true;
	try {
		commitWatch(commit);
	} finally {
		takingCommit = false;
		Atomics.store(state, 1, posted);
		Atomics.notify(state, 1);
	}
}

function workerUrl(): URL {
	// The package export map, never a path beside this module: a stale compiled worker.js next to
	// the source cannot be the worker that runs (it must be the built package entry).
	return pathToFileURL(createRequire(import.meta.url).resolve(DURABLE_WORKER_SPECIFIER));
}

function sameImage(left: unknown, right: unknown): boolean {
	if (left === right) return true;
	if (left instanceof Uint8Array && right instanceof Uint8Array)
		return left.byteLength === right.byteLength && left.every((byte, i) => byte === right[i]);
	if (left === null || right === null || typeof left !== "object" || typeof right !== "object") return false;
	if (Array.isArray(left) !== Array.isArray(right)) return false;
	const leftKeys = Object.keys(left),
		rightKeys = Object.keys(right);
	return (
		leftKeys.length === rightKeys.length &&
		leftKeys.every((key) => sameImage((left as Record<string, unknown>)[key], (right as Record<string, unknown>)[key]))
	);
}

class DurableHost {
	readonly session = randomUUID();
	readonly worker: Worker;
	readonly ready: Promise<string>;
	dead: DurableHostUnknownOutcomeError | undefined;
	/** Whether the worker reported test controls in its hello. */
	testControls = false;
	/**
	 * Messages each way, function crossings, and the JS thread's own time posting (image encode plus
	 * postMessage) and taking replies (image decode), in ms: the hop budget's measure (row 200). */
	statistics = {
		/** Round trips: requests that take a reply (calls, opens, test arms). */
		calls: 0,
		posted: 0,
		received: 0,
		crossings: 0,
		drops: 0,
		postMs: 0,
		replyMs: 0,
		localChecks: 0,
		unholds: 0,
	};
	/** Measurement only (TS_DRP_DURABLE_OPSTATS=1 in the worker): calls, JS ms and reply image nodes by member. */
	readonly opStatistics = new Map<string, { calls: number; postMs: number; replyMs: number; nodes: number }>();
	private readonly postCost = new Map<number, number>();
	/** Route A: granted holds by their check handle; their release handle and hold id map back to it. */
	readonly grants = new Map<number, Readonly<{ hold: number; release: number }>>();
	private readonly grantByHold = new Map<number, number>();
	readonly grantByRelease = new Map<number, number>();
	private nextId = 1;
	private inFlight = 0;
	/** Measurement only (trace): the store (open call id) each function handle belongs to. */
	private readonly storeOf = new Map<number, number>();
	private decodingStore: number | undefined;
	private readonly pending = new Map<number, Pending>();
	private readonly mirrors = new Map<number, MirrorEntry>();
	private readonly handleOf = new WeakMap<Function, number>();
	private readonly turns = new Set<number>();
	private readonly closes = new Set<number>();
	private readonly probeCaptures = new Set<number>();
	private readonly probes = new WeakMap<object, Readonly<{ probe: unknown; snapshot: unknown }>>();
	private readonly rowsStates = new WeakMap<object, RowsState>();
	private drops: (readonly [number, number])[] = [];
	private dropTimer: ReturnType<typeof setTimeout> | undefined;
	private readonly finalizer = new FinalizationRegistry<Readonly<{ handle: number; entry: MirrorEntry }>>(
		({ handle, entry }) => this.report(handle, entry)
	);

	constructor() {
		this.worker = new Worker(workerUrl(), {
			workerData: {
				session: this.session,
				testControls,
				...(testControls && commitShared !== undefined ? { commitShared } : {}),
			},
		});
		this.worker.unref();
		let greet!: (url: string) => void, refuse!: (error: unknown) => void;
		this.ready = new Promise<string>((resolve, reject) => {
			greet = resolve;
			refuse = reject;
		});
		this.ready.catch(() => undefined);
		this.worker.on("message", (message: WorkerMessage) => {
			if (message.s !== this.session) return; // G4
			if (message.t === "hello") {
				if (message.v !== DURABLE_HOST_PROTOCOL) return this.die(`protocol ${message.v} != ${DURABLE_HOST_PROTOCOL}`);
				this.testControls = message.testControls;
				return greet(message.url);
			}
			if (message.t === "refused") return this.die(`worker refused: ${message.reason}`);
			if (message.t === "unhold") {
				this.statistics.unholds++;
				const check = this.grantByHold.get(message.hold);
				if (check !== undefined) this.ungrant(check);
				return;
			}
			if (message.t === "commit") return takeDurableWorkerCommit();
			if (message.t === "sqlFaulted") {
				sqlFaultListener?.();
				return;
			}
			if (message.t === "sql") {
				const { id, c, l, m, q, r } = message.e;
				sqlListener?.({ connection: c, location: l, method: m, sql: q, rows: r, stack: sqlCallStacks.get(id) });
				return;
			}
			if (message.t === "stuck") {
				// Diagnostics only (TS_DRP_DURABLE_DEBUG_WAITS=1): a journal writer parked behind a hold for long.
				if (message.grantedMs !== undefined) {
					console.error(
						`DURABLE-OVERLAP-GRANTED #${message.waiting[0]} after ${message.grantedMs.toFixed(1)} ms (another flow's hold)`
					);
					return;
				}
				const describe = (id: number | undefined) => `#${id} ${(id === undefined ? "" : debugStacks.get(id)) ?? ""}`;
				console.error(
					`${message.overlap === true ? "DURABLE-OVERLAP acquisition during an open hold" : "durable writer queue"}: ${message.waiting.map(describe).join("\n---\n")}\n=== behind hold ${describe(message.holder)}`
				);
				return;
			}
			this.onReply(message);
		});
		this.worker.on("error", (error: unknown) => this.die(error instanceof Error ? error.message : "worker error"));
		this.worker.on("exit", (code: number) => this.die(`worker exited (${code})`));
		this.dying = (reason) => refuse(new DurableHostUnknownOutcomeError(reason));
		this.post({ t: "hello", s: this.session, v: DURABLE_HOST_PROTOCOL });
		if (testControls && sqlListener !== undefined) this.observe(true);
	}

	/**
	 * Test controls only: start or stop the worker's statement reports.
	 * @param on
	 */
	observe(on: boolean): void {
		if (this.dead === undefined) this.post({ t: "observe", s: this.session, on });
	}

	/**
	 * Test controls only: arm or clear the worker's statement fault.
	 * @param rule
	 */
	faultSql(rule: DurableSqlFaultRule | null): void {
		if (this.dead === undefined) this.post({ t: "sqlFault", s: this.session, rule });
	}

	private dying: (reason: string) => void = () => undefined;

	private post(message: HostMessage): void {
		this.statistics.posted++;
		this.worker.postMessage(message);
	}

	/**
	 * Route A: drops one hold's grant (its check is posted again from now on).
	 * @param check - The hold's check handle.
	 */
	ungrant(check: number): void {
		const grant = this.grants.get(check);
		if (grant === undefined) return;
		this.grants.delete(check);
		this.grantByHold.delete(grant.hold);
		this.grantByRelease.delete(grant.release);
	}

	/** Route A: drops every grant (a store close, worker death). */
	ungrantAll(): void {
		this.grants.clear();
		this.grantByHold.clear();
		this.grantByRelease.clear();
	}

	die(reason: string): void {
		if (this.dead !== undefined) return;
		const error = new DurableHostUnknownOutcomeError(reason);
		this.dead = error;
		this.ungrantAll();
		if (current === this) current = undefined;
		this.dying(reason);
		const pending = [...this.pending.values()];
		this.pending.clear();
		this.inFlight = 0;
		for (const entry of pending) entry.reject(error);
		if (this.dropTimer !== undefined) clearTimeout(this.dropTimer);
	}

	private report(handle: number, entry: MirrorEntry): void {
		if (entry.reported) return;
		entry.reported = true;
		this.ungrant(handle); // a collected check mirror can no longer be called
		if (this.mirrors.get(handle) === entry) this.mirrors.delete(handle);
		this.queueDrop(handle, entry.received);
	}

	private queueDrop(handle: number, count: number): void {
		if (count <= 0 || this.dead !== undefined) return;
		this.drops.push([handle, count]);
		this.statistics.drops++;
		// Piggybacked on the next operation; a quiet host flushes them on its own (unref'd) timer.
		this.dropTimer ??= setTimeout(() => {
			this.dropTimer = undefined;
			if (this.drops.length === 0 || this.dead !== undefined) return;
			const drops = this.takeDrops();
			if (drops !== undefined) this.post({ t: "drop", s: this.session, drops });
		}, 1000);
		this.dropTimer.unref?.();
	}

	private takeDrops(): (readonly [number, number])[] | undefined {
		if (this.drops.length === 0) return undefined;
		const drops = this.drops;
		this.drops = [];
		return drops;
	}

	private begin(rows: RowsState | undefined, send: (id: number) => void): Promise<unknown> {
		if (this.dead !== undefined) return Promise.reject(this.dead);
		if (this.inFlight >= DURABLE_HOST_MAX_IN_FLIGHT) return Promise.reject(new RangeError("DURABLE_HOST_QUEUE_FULL"));
		const id = this.nextId++;
		this.statistics.calls++;
		if (debugWaits) debugStacks.set(id, deepDiagnosticStack());
		if (sqlListener !== undefined) sqlCallStacks.set(id, deepDiagnosticStack());
		if (traceOn) {
			const record: DurableTraceRecord = {
				id,
				post: performance.timeOrigin + performance.now(),
				inflight: this.inFlight,
				phase: String((globalThis as { __durTracePhase?: unknown }).__durTracePhase ?? ""),
				...traceSite(),
			};
			traceRecords.push(record);
			traceById.set(id, record);
		}
		return new Promise<unknown>((resolve, reject) => {
			this.pending.set(id, { resolve, reject, rows });
			if (this.inFlight++ === 0) this.worker.ref(); // an unacknowledged operation keeps the process alive
			if (rows !== undefined) rows.inflight++;
			const sent = performance.now();
			try {
				send(id);
				const cost = performance.now() - sent;
				this.statistics.postMs += cost;
				if (opStatsOn) this.postCost.set(id, cost);
			} catch (error) {
				this.pending.delete(id);
				this.settled(rows);
				reject(error);
			}
		});
	}

	private settled(rows: RowsState | undefined): void {
		if (rows !== undefined) rows.inflight--;
		if (--this.inFlight === 0 && this.dead === undefined) this.worker.unref();
	}

	open(family: DurableFamily, args: readonly unknown[]): Promise<unknown> {
		return this.begin(undefined, (id) => {
			if (traceOn) {
				const record = traceById.get(id);
				if (record !== undefined) {
					record.store = id;
					record.file = String((args[0] as { filename?: unknown } | undefined)?.filename ?? "");
				}
			}
			const image = this.encode(args);
			const drops = this.takeDrops();
			this.post({ t: "open", s: this.session, id, family, args: image, ...(drops === undefined ? {} : { drops }) });
		});
	}

	arm(method: string, point: DurableFaultPoint, ms?: number): Promise<unknown> {
		return this.begin(undefined, (id) =>
			this.post({ t: "arm", s: this.session, id, method, point, ...(ms === undefined ? {} : { ms }) })
		);
	}

	private invoke(
		handle: number,
		self: boolean,
		rows: RowsState | undefined,
		args: readonly unknown[]
	): Promise<unknown> {
		return this.begin(rows, (id) => {
			if (traceOn) {
				const record = traceById.get(id);
				if (record !== undefined) record.store = this.storeOf.get(handle);
			}
			const image = this.encode(args);
			const drops = this.takeDrops();
			this.post({
				t: "call",
				s: this.session,
				id,
				h: handle,
				self,
				args: image,
				...(drops === undefined ? {} : { drops }),
			});
		});
	}

	private encode(value: unknown): Image {
		// A mirror passed back crosses as its worker handle; a JS-thread callback cannot cross (-1:
		// the worker rebuilds it as a function that throws, which the store refuses as bad input).
		return encodeImage(value, { fn: (fn) => this.handleOf.get(fn) ?? -1 });
	}

	private onReply(message: ReplyMessage): void {
		const taken = performance.now();
		try {
			this.takeReply(message);
		} finally {
			const cost = performance.now() - taken;
			this.statistics.replyMs += cost;
			if (message.op !== undefined) {
				const entry = this.opStatistics.get(message.op) ?? { calls: 0, postMs: 0, replyMs: 0, nodes: 0 };
				entry.calls++;
				entry.postMs += this.postCost.get(message.id) ?? 0;
				entry.replyMs += cost;
				entry.nodes += message.image.nodes.length;
				this.opStatistics.set(message.op, entry);
			}
			this.postCost.delete(message.id);
		}
	}

	private takeReply(message: ReplyMessage): void {
		this.statistics.received++;
		let traceStore: number | undefined;
		if (traceOn) {
			const record = traceById.get(message.id);
			traceStore = record?.store ?? message.id;
			if (record !== undefined) {
				traceById.delete(message.id);
				record.recv = performance.timeOrigin + performance.now();
				record.op = message.op;
				record.ws = message.tw?.[0];
				record.we = message.tw?.[1];
			}
		}
		const pending = this.pending.get(message.id);
		sqlCallStacks.delete(message.id);
		if (pending === undefined) return;
		this.pending.delete(message.id);
		this.settled(pending.rows);
		if (pending.rows !== undefined && message.alive !== undefined) pending.rows.alive = message.alive;
		if (message.adapt !== undefined) {
			for (const handle of message.adapt.turns) this.turns.add(handle);
			if (message.adapt.probeCapture !== undefined) this.probeCaptures.add(message.adapt.probeCapture);
			if (message.adapt.close !== undefined) this.closes.add(message.adapt.close);
		}
		let root: { v?: unknown; p?: unknown };
		try {
			if (traceOn) this.decodingStore = traceStore;
			root = this.decode(message.image, message.rows) as { v?: unknown; p?: unknown };
		} catch (error) {
			return pending.reject(error);
		} finally {
			this.decodingStore = undefined;
		}
		if (!message.ok) return pending.reject(root.v);
		const result = root.v as { ok?: unknown; value?: unknown } | undefined;
		if (root.p !== undefined && result?.ok === true && typeof result.value === "object" && result.value !== null)
			this.probes.set(result.value, Object.freeze({ probe: root.p, snapshot: encodeImage(result.value) }));
		// Route A: only an acquisition's reply grants, so no release of this hold can have been posted before it.
		if (message.hold !== undefined && this.dead === undefined) {
			const { id, check, release } = message.hold;
			this.grants.set(check, Object.freeze({ hold: id, release }));
			this.grantByHold.set(id, check);
			this.grantByRelease.set(release, check);
		}
		pending.resolve(root.v);
	}

	private decode(image: Image, rows: ReplyMessage["rows"]): unknown {
		const tally = new Map<number, number>();
		for (const node of image.nodes) if (node.k === "fn" && node.h > 0) tally.set(node.h, (tally.get(node.h) ?? 0) + 1);
		this.statistics.crossings += tally.size;
		const value = decodeImage(image, { fn: (handle, home) => this.mirror(handle, home, rows) });
		for (const [handle, count] of tally) {
			const entry = this.mirrors.get(handle);
			if (entry !== undefined && !entry.reported && entry.ref.deref() !== undefined) entry.received += count;
			else this.queueDrop(handle, count); // crossed inside an already delivered function: not held anew
		}
		return value;
	}

	private mirror(
		handle: number,
		home: () => object | undefined,
		rows: ReplyMessage["rows"]
	): Readonly<{ fn: Function; fresh: boolean }> {
		const known = this.mirrors.get(handle);
		const alive = known?.ref.deref();
		if (known !== undefined && alive !== undefined && !known.reported) return { fn: alive, fresh: false };
		if (known !== undefined) this.report(handle, known);
		const fn = this.build(handle, home, rows);
		if (traceOn && this.decodingStore !== undefined && !this.storeOf.has(handle)) this.storeOf.set(handle, this.decodingStore);
		const entry: MirrorEntry = { ref: new WeakRef(fn), received: 0, reported: false };
		this.mirrors.set(handle, entry);
		this.handleOf.set(fn, handle);
		this.finalizer.register(fn, { handle, entry });
		return { fn, fresh: true };
	}

	private build(handle: number, home: () => object | undefined, rows: ReplyMessage["rows"]): Function {
		const host = this;
		if (rows !== undefined && rows.fn === handle) {
			const exact = rows.rows;
			const owner = home();
			const state: RowsState = { inflight: 0, alive: exact !== null };
			if (owner !== undefined) this.rowsStates.set(owner, state);
			return function readExactCanonicalRows(this: unknown): readonly Uint8Array[] {
				if (owner === undefined || this !== owner) throw new TypeError("malformed-input");
				if (exact === null || !state.alive || state.inflight > 0) throw new TypeError("retirement-released");
				return Object.freeze(exact.map((bytes) => bytes.slice()));
			};
		}
		if (this.probeCaptures.has(handle))
			return function captureCurrentProbe(this: unknown, observation: unknown): unknown {
				if (this !== home() || observation === null || typeof observation !== "object") return undefined;
				const entry = host.probes.get(observation);
				if (entry === undefined) return undefined;
				host.probes.delete(observation);
				return sameImage(encodeImage(observation), entry.snapshot) ? entry.probe : undefined;
			};
		const turn = this.turns.has(handle),
			close = this.closes.has(handle);
		let closing: Promise<undefined> | undefined;
		const remote = function (this: unknown, ...args: unknown[]): Promise<unknown> {
			// Route A: a granted hold's check answers success here; its release or the store's close drops grants first.
			if (host.dead === undefined) {
				if (host.grants.has(handle)) {
					host.statistics.localChecks++;
					return Promise.resolve(undefined);
				}
				const granted = host.grantByRelease.get(handle);
				if (granted !== undefined) host.ungrant(granted);
				if (close) host.ungrantAll();
			}
			const owner = home();
			const self = owner !== undefined && this === owner;
			const rowsState = self ? host.rowsStates.get(owner) : undefined;
			const send = (): Promise<unknown> => host.invoke(handle, self, rowsState, args);
			// Close is one stable promise per store; a native close failure (an idle connection's,
			// rule C1) crosses as the close reply's error and rejects it, as the inline store's close does.
			if (close) return (closing ??= send().then(() => undefined));
			if (turn) {
				const wait = backgroundSliceTurn();
				if (wait !== undefined) return wait.then(send);
			}
			return send();
		};
		return remote;
	}
}

function host(): DurableHost {
	if (current === undefined || current.dead !== undefined) current = new DurableHost();
	return current;
}

/**
 * Opens a live journal in the durable worker.
 * @param options - The journal factory's options (structured: filename and initialization).
 * @returns The JS-thread mirror of the worker store's facade.
 */
export async function openDurableJournalStore<T>(options: unknown): Promise<T> {
	return (await host().open("journal", [options])) as T;
}

/**
 * Test seam: arms one fault for the next call of `method` in the current worker.
 * @param method
 * @param point
 * @param ms
 */
export async function armDurableHostFault(method: string, point: DurableFaultPoint, ms?: number): Promise<void> {
	await host().arm(method, point, ms);
}

/** Test seam: terminates the current worker (V8 termination; an open transaction never commits). */
export async function terminateDurableHost(): Promise<void> {
	const target = current;
	if (target === undefined) return;
	await target.worker.terminate();
	target.die("terminated");
}

/** Test and measurement seam: message counts of the current host and the module its worker runs. */
export async function durableHostStatistics(): Promise<
	Readonly<{
		calls: number;
		posted: number;
		received: number;
		crossings: number;
		drops: number;
		postMs: number;
		replyMs: number;
		localChecks: number;
		unholds: number;
		workerUrl: string;
		ops: Readonly<Record<string, Readonly<{ calls: number; postMs: number; replyMs: number; nodes: number }>>>;
	}>
> {
	const target = host();
	const workerUrl = await target.ready;
	const ops = Object.fromEntries([...target.opStatistics].map(([op, entry]) => [op, { ...entry }]));
	return Object.freeze({ ...target.statistics, workerUrl, ops });
}
