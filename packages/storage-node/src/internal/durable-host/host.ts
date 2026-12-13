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
 * - row 204 (formal/durable-hold-snapshot.qnt): a granted hold freezes the journal file, so the retirement image the
 *   worker read in the acquisition's own turn (or a posted image read's reply under the grant) answers that store's
 *   readRetirementImage (same object) and its probe's checkCurrent here, success only, while the grant stands and the
 *   store is quiet: no call posted on it since other than pure reads, none in flight, none answered but ok.
 * - row 208 (same model, memo): a pure read posted while the snapshot answers whose reply is ok is kept in the
 *   snapshot's read memo; the same member called the same way with the same arguments is answered from it, a fresh
 *   decode, under the same rule. A re-armed snapshot starts an empty memo; a read posted before it is never kept.
 *
 * Worker death (crash, OOM, terminate) rejects every pending operation with
 * DurableHostUnknownOutcomeError and poisons every store of that worker: its outcome is unknown,
 * and the room resolves it by operation identity on reopen (a journal append is idempotent by its
 * vertex digest), never by assuming either outcome.
 */
import { captureJournalRetirementObject } from "@ts-drp/live-journal";
import { randomUUID } from "node:crypto";
import { createRequire } from "node:module";
import { pathToFileURL } from "node:url";
import { Worker } from "node:worker_threads";

import { backgroundSliceTurn } from "../host-slice.js";
import { deepDiagnosticStack } from "../native-read-reservation.js";
import { decodeImage, encodeImage, type Image, type ImageFunction, isImageFunction } from "./codec.js";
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
	constructor(readonly reason: string) {
		super(`DURABLE_HOST_UNKNOWN_OUTCOME: ${reason}`);
		this.name = "DurableHostUnknownOutcomeError";
	}
}

/** G21: operations in flight per host. A full queue refuses; it never grows. */
export const DURABLE_HOST_MAX_IN_FLIGHT = 4096;

type ReplyMessage = Extract<WorkerMessage, { t: "reply" }>;
type Pending = Readonly<{
	resolve(value: unknown): void;
	reject(error: unknown): void;
}> & {
	readonly rows: RowsState | undefined;
	/** Row 204: the store the call belongs to, whether the member is a pure read, the store's epoch after posting. */
	store?: number;
	pure?: boolean;
	epoch?: number;
	/** Row 204: a posted image read's captured object id (its reply may re-arm the store's snapshot). */
	objectId?: string;
	/** Row 208: a pure read posted while the store's snapshot answered (its ok reply enters that snapshot's memo). */
	memo?: MemoRead;
	/** Row 252: a pure read's plain arguments, member and receiver (its ok, revision-stamped reply is a seed candidate). */
	seedArgs?: Image;
	seedHandle?: number;
	seedSelf?: boolean;
	/** Row 260: the control read view it is a member call on. */
	view?: ControlView;
};
/** Row 252: a pure read's ok answer with the store revision the worker bracketed it with. */
type SeedRead = Readonly<{ handle: number; self: boolean; args: Image; value: Image; rev: readonly number[] }>;
/** Row 252: seed candidates kept per store (the latest per read). */
const SEED_CANDIDATES_MAX = 8;
const sameRevision = (a: readonly number[] | undefined, b: unknown): boolean =>
	a !== undefined &&
	Array.isArray(b) &&
	a.length === 3 &&
	b.length === 3 &&
	a[0] === b[0] &&
	a[1] === b[1] &&
	a[2] === b[2];
/** Row 208: one pure read (member, receiver, arguments) and, once kept, its ok answer. */
type MemoRead = {
	readonly gen: number;
	readonly handle: number;
	readonly self: boolean;
	readonly args: Image;
	value?: Image;
};
/** Row 208: at most this many reads kept per snapshot. */
const SNAPSHOT_MEMO_MAX = 32;
/** Row 204: a store's posting state: non-pure calls posted (epoch) and pure reads awaiting their reply. */
type StoreState = { epoch: number; pureInflight: number };
/** Row 204: a hold's image snapshot (the hold's check handle, the store epoch it was taken at, its result). */
type Snapshot = {
	readonly check: number;
	readonly epoch: number;
	readonly gen: number;
	readonly objectId: string;
	readonly image: Image;
	readonly probe: Readonly<{ checkCurrent(): Promise<unknown> }> | undefined;
	/** The acquisition's probe is handed out with the first local answer; later answers get forwarding probes. */
	probeDelivered: boolean;
	/** Row 208: pure reads kept from ok replies posted under this snapshot. */
	readonly reads: MemoRead[];
};
type MirrorEntry = { readonly ref: WeakRef<ImageFunction>; received: number; reported: boolean };
type RowsState = { inflight: number; alive: boolean };
/**
 * Row 260 (formal/durable-control-read.qnt): a delivered retirement control read (a one-use view): its rows, its
 * release member, its store, its member calls in flight, and whether its release was called.
 */
type ControlView = {
	readonly rows: RowsState;
	readonly release: number;
	readonly store: number | undefined;
	calls: number;
	released: boolean;
};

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
	/** Row 260: answered without a round trip (a local release). */
	local?: "release";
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
	/**
	 * The observer's tag (its `tag()` answer) taken when the call the statement ran under was posted, so a test can
	 * count the statement where it counted a JS-thread statement: in the step that ran (here: posted) it. Undefined
	 * without `tag`, or for a statement that ran under no posted call.
	 */
	tag: unknown;
}>;
let sqlListener: ((event: DurableWorkerSqlEvent) => void) | undefined;
let sqlPostTag: (() => unknown) | undefined;
// The JS stack (and the observer's tag) of each posted call while the statement observer is on (its events carry
// the call id).
const sqlCallStacks = new Map<number, string>();
const sqlCallTags = new Map<number, unknown>();

/**
 * Test seam only (test-instrumentation.ts): reports every SQL call the durable worker's connections make, in the
 * order the worker made them, each with the JS stack of the call it ran under, so a test that counted or
 * attributed a store's statements through node:sqlite seams on this thread keeps that contract now that the store
 * runs in the worker. A statement's event is delivered before its operation's reply. Requires a worker spawned with
 * test controls: call enableDurableHostTestControls() (or this) before the first durable store opens.
 * @param listener - Receives each event; undefined stops observing.
 * @param options - tag: read synchronously when each durable call is posted; its answer rides on that call's events.
 */
export async function observeDurableWorkerSql(
	listener: ((event: DurableWorkerSqlEvent) => void) | undefined,
	options?: Readonly<{ tag?(): unknown }>
): Promise<void> {
	if (listener !== undefined) testControls = true;
	sqlListener = listener;
	sqlPostTag = listener === undefined ? undefined : options?.tag;
	if (listener === undefined) {
		sqlCallStacks.clear();
		sqlCallTags.clear();
	}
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
export async function faultDurableWorkerSql(
	rule: DurableSqlFaultRule | undefined,
	onFault?: () => void
): Promise<void> {
	const target = current;
	if (target === undefined || target.dead !== undefined) throw new TypeError("DURABLE_HOST_NOT_RUNNING");
	await target.ready;
	if (!target.testControls)
		throw new TypeError("DURABLE_HOST_TEST_CONTROLS_DISABLED: the worker was spawned without test controls");
	sqlFaultListener = rule === undefined ? undefined : onFault;
	// One ordered port: the worker reads the rule before any call posted after this returns.
	target.faultSql(rule ?? null);
}

/** One statement run a durable worker connection is about to start (gateDurableWorkerRuns). */
export type DurableWorkerRun = Readonly<{ location: string | null; sql: string }>;
// Int32 slots: [0] runs the worker posted, [1] runs this thread answered, [2] the request's byte length, [3] the
// verdict (0 run, 1 throw), [4] the verdict message's byte length, [5] 1 while a gate is set. Bytes from 32.
const RUN_GATE_HEADER = 32;
const RUN_GATE_BYTES = 16_384;
let runGate: ((run: DurableWorkerRun) => void) | undefined;
let runGateShared: SharedArrayBuffer | undefined;
let takingRun = false;

/**
 * Test seam only (test-instrumentation.ts): later spawned workers accept fault arming, and can be gated by
 * gateDurableWorkerRuns at any later time.
 */
export function enableDurableHostTestControls(): void {
	testControls = true;
	runGateShared ??= new SharedArrayBuffer(RUN_GATE_HEADER + RUN_GATE_BYTES);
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

/**
 * Test seam only (test-instrumentation.ts), row 277: the worker-side counterpart of a test's node:sqlite
 * `StatementSync.prototype.run` hook on this thread. While a gate is set, the worker pauses before each statement
 * run on its connections (before it runs, inside its transaction) until `gate` ran on this thread with that run;
 * if `gate` throws, the worker's run throws an Error with the same message instead of running, exactly where a
 * native failure of that statement would throw. `gate` runs when the worker's notice arrives, or earlier, at
 * `takeDurableWorkerRun()`, which the test's own run hook calls before this thread runs a statement, so the runs
 * of both threads reach the hook in their true order and "the first write after X" is the same write whichever
 * thread runs it. Undefined clears the gate (a paused run then runs). A worker that can be gated is one spawned
 * after this was first called or after enableDurableHostTestControls(); gating an older live worker throws.
 * Production never sets it. Model: formal/durable-close-retry.qnt (faultOnTarget, noDeadAttempt).
 * @param gate - Decides each worker run (throw to fail it); undefined clears the gate.
 */
export function gateDurableWorkerRuns(gate: ((run: DurableWorkerRun) => void) | undefined): void {
	testControls = true;
	runGateShared ??= new SharedArrayBuffer(RUN_GATE_HEADER + RUN_GATE_BYTES);
	const target = current;
	if (gate !== undefined && target !== undefined && target.dead === undefined && !target.runGated)
		throw new TypeError(
			"DURABLE_HOST_RUN_GATE_UNAVAILABLE: the worker was spawned before the run gate (call enableDurableHostTestControls before the first durable store opens)"
		);
	runGate = gate;
	Atomics.store(new Int32Array(runGateShared, 0, RUN_GATE_HEADER / 4), 5, gate === undefined ? 0 : 1);
	// A run paused under the previous gate runs.
	if (gate === undefined) takeDurableWorkerRun();
}

/** Test seam only: decides the worker run paused at the gate, if any (see gateDurableWorkerRuns). */
export function takeDurableWorkerRun(): void {
	// The gate's own native statements (the test's hook calls this again) never re-enter it.
	if (runGateShared === undefined || takingRun) return;
	const shared = runGateShared;
	const state = new Int32Array(shared, 0, RUN_GATE_HEADER / 4);
	const posted = Atomics.load(state, 0);
	if (posted === Atomics.load(state, 1)) return;
	const length = Atomics.load(state, 2);
	const run = JSON.parse(
		new TextDecoder().decode(new Uint8Array(shared, RUN_GATE_HEADER, length).slice())
	) as DurableWorkerRun;
	let verdict = 0,
		message = "";
	const gate = runGate;
	if (gate !== undefined) {
		takingRun = true;
		try {
			gate(run);
		} catch (error) {
			verdict = 1;
			message = error instanceof Error ? error.message : String(error);
		} finally {
			takingRun = false;
		}
	}
	const bytes = new TextEncoder().encode(message).subarray(0, RUN_GATE_BYTES);
	new Uint8Array(shared, RUN_GATE_HEADER, bytes.length).set(bytes);
	Atomics.store(state, 3, verdict);
	Atomics.store(state, 4, bytes.length);
	Atomics.store(state, 1, posted);
	Atomics.notify(state, 1);
}

function workerUrl(): URL {
	// The package export map, never a path beside this module: a stale compiled worker.js next to
	// the source cannot be the worker that runs (it must be the built package entry).
	return pathToFileURL(createRequire(import.meta.url).resolve(DURABLE_WORKER_SPECIFIER));
}

/**
 * Row 204: whether a pure read answered ok (then it poisoned nothing): `{ok: true, ...}`, or readReplay's
 * `{readiness, firstPage?}` whose parts are each ok.
 * @param value - The decoded answer.
 * @returns True when every part answered ok.
 */
function pureAnsweredOk(value: unknown): boolean {
	const answer = value as
		| { ok?: unknown; readiness?: { ok?: unknown }; firstPage?: { ok?: unknown } }
		| null
		| undefined;
	if (answer?.ok === true) return true;
	return (
		answer !== null &&
		typeof answer === "object" &&
		!("ok" in answer) &&
		answer.readiness?.ok === true &&
		(answer.firstPage === undefined || answer.firstPage.ok === true)
	);
}

/**
 * Row 208: whether an image is plain data (no function, capability reference or error node), so a fresh decode of it
 * is exactly what a reply decode would give.
 * @param image - The image.
 * @returns True when plain.
 */
function plainImage(image: Image): boolean {
	return image.nodes.every((node) => node.k !== "fn" && node.k !== "ref" && node.k !== "e");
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
	/** Row 277: spawned with the run gate's shared buffer (gateDurableWorkerRuns can gate it). */
	readonly runGated: boolean;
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
		localImages: 0,
		localProbeChecks: 0,
		localReads: 0,
		/** Row 252: memo entries seeded from revision-stamped reads at an acquisition. */
		seededReads: 0,
		/** Row 260: control-read releases answered here. */
		localReleases: 0,
	};
	/** Measurement only (TS_DRP_DURABLE_OPSTATS=1 in the worker): calls, JS ms and reply image nodes by member. */
	readonly opStatistics = new Map<string, { calls: number; postMs: number; replyMs: number; nodes: number }>();
	/** Round trips per opened durable store (keyed by store id, its open call's id). */
	readonly storeCalls = new Map<number, { calls: number; file: string }>();
	private readonly postCost = new Map<number, number>();
	/** Route A: granted holds by their check handle; their release handle and hold id map back to it. */
	/** Route A: granted holds by check handle (the hold's id, release handle and store, when known). */
	readonly grants = new Map<number, Readonly<{ hold: number; release: number; store: number | undefined }>>();
	private readonly grantByHold = new Map<number, number>();
	readonly grantByRelease = new Map<number, number>();
	private nextId = 1;
	private inFlight = 0;
	/** The store (its open call's id) each function handle belongs to (row 204; the trace names it too). */
	readonly storeOf = new Map<number, number>();
	private decodingStore: number | undefined;
	// Row 204: the stores' pure-read and image-reader handles, their posting state, snapshots and snapshot probes.
	private readonly pureHandles = new Set<number>();
	private readonly imageHandles = new Set<number>();
	private readonly storeStates = new Map<number, StoreState>();
	private readonly holdOfStore = new Map<number, number>();
	private readonly snapshots = new Map<number, Snapshot>();
	/** Row 252: each store's latest revision-stamped pure reads (seed candidates for its next granted snapshot). */
	private readonly seeds = new Map<number, SeedRead[]>();
	private readonly probeChecks = new Map<number, Readonly<{ store: number; gen: number }>>();
	private snapshotGen = 0;
	private readonly pending = new Map<number, Pending>();
	private readonly mirrors = new Map<number, MirrorEntry>();
	private readonly handleOf = new WeakMap<ImageFunction, number>();
	private readonly turns = new Set<number>();
	private readonly closes = new Set<number>();
	private readonly probeCaptures = new Set<number>();
	private readonly probes = new WeakMap<object, Readonly<{ probe: unknown; snapshot: unknown }>>();
	private readonly rowsStates = new WeakMap<object, RowsState>();
	/** Row 260: delivered control read views by member handle. */
	private readonly controlViews = new Map<number, ControlView>();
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
				...(testControls && runGateShared !== undefined ? { runGateShared } : {}),
			},
		});
		this.runGated = testControls && runGateShared !== undefined;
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
			if (message.t === "run") return takeDurableWorkerRun();
			if (message.t === "sqlFaulted") {
				sqlFaultListener?.();
				return;
			}
			if (message.t === "sql") {
				const { id, c, l, m, q, r } = message.e;
				sqlListener?.({
					connection: c,
					location: l,
					method: m,
					sql: q,
					rows: r,
					stack: sqlCallStacks.get(id),
					tag: sqlCallTags.get(id),
				});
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
				const describe = (id: number | undefined): string =>
					`#${id} ${(id === undefined ? "" : debugStacks.get(id)) ?? ""}`;
				console.error(
					`${message.overlap === true ? "DURABLE-OVERLAP acquisition during an open hold" : "durable writer queue"}: ${message.waiting.map(describe).join("\n---\n")}\n=== behind hold ${describe(message.holder)}`
				);
				return;
			}
			this.onReply(message);
		});
		this.worker.on("error", (error: unknown) => this.die(error instanceof Error ? error.message : "worker error"));
		this.worker.on("exit", (code: number) => this.die(`worker exited (${code})`));
		this.dying = (reason): void => refuse(new DurableHostUnknownOutcomeError(reason));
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

	/**
	 * Route A, row 251 (formal/durable-hold-mirror.qnt, closeOther): a store's close drops that store's grants, snapshot
	 * and snapshot probes. Another store's holds are separate native transactions on separate connections (each store
	 * has its own read reservation owner), which that close neither ends nor changes, and the worker pushes "unhold"
	 * for every hold a close does end. A close whose store is unknown drops every grant.
	 * @param store - The closed store (its open call's id), or undefined.
	 */
	ungrantStore(store: number | undefined): void {
		if (store === undefined) return this.ungrantAll();
		for (const [check, grant] of [...this.grants])
			if (grant.store === undefined || grant.store === store) this.ungrant(check);
		this.snapshots.delete(store);
		this.seeds.delete(store);
		this.holdOfStore.delete(store);
		for (const [handle, entry] of [...this.probeChecks]) if (entry.store === store) this.probeChecks.delete(handle);
	}

	/** Route A: drops every grant (worker death, or a close of an unknown store). */
	ungrantAll(): void {
		this.grants.clear();
		this.grantByHold.clear();
		this.grantByRelease.clear();
		this.snapshots.clear();
		this.seeds.clear();
		this.probeChecks.clear();
	}

	private stateOf(store: number): StoreState {
		let state = this.storeStates.get(store);
		if (state === undefined) this.storeStates.set(store, (state = { epoch: 0, pureInflight: 0 }));
		return state;
	}

	/**
	 * Row 204: whether a snapshot still answers: the worker lives, the hold's grant stands, no non-pure call was posted
	 * on the store since it was taken, and no pure read is in flight.
	 * @param store - The store.
	 * @param snapshot - Its snapshot.
	 * @returns True when a local answer is exact.
	 */
	private snapshotAnswers(store: number, snapshot: Snapshot): boolean {
		const state = this.storeStates.get(store);
		return (
			this.dead === undefined &&
			this.grants.has(snapshot.check) &&
			state !== undefined &&
			state.epoch === snapshot.epoch &&
			state.pureInflight === 0
		);
	}

	/**
	 * Row 204: answers a readRetirementImage call from the store's snapshot, or undefined (the call is posted).
	 * @param handle - The image reader's handle.
	 * @param input - The call's input.
	 * @returns The answer (a fresh frozen result, as a reply decodes), or undefined.
	 */
	localImage(handle: number, input: unknown): Promise<unknown> | undefined {
		const store = this.storeOf.get(handle);
		const snapshot = store === undefined ? undefined : this.snapshots.get(store);
		if (store === undefined || snapshot === undefined || !this.snapshotAnswers(store, snapshot)) return undefined;
		let objectId: string;
		try {
			objectId = captureJournalRetirementObject(input);
		} catch {
			return undefined;
		}
		if (objectId !== snapshot.objectId) return undefined;
		let result: { ok?: unknown; value?: unknown };
		try {
			result = decodeImage(snapshot.image, {
				fn: () => {
					throw new TypeError("DURABLE_SNAPSHOT_FUNCTION");
				},
			}) as { ok?: unknown; value?: unknown };
		} catch {
			return undefined;
		}
		const original = snapshot.probe;
		let probe: unknown;
		if (original !== undefined && !snapshot.probeDelivered) {
			snapshot.probeDelivered = true;
			probe = original;
		} else if (original !== undefined) {
			// The worker would capture a new probe for this observation over the same basis (same token): it answers
			// what the original probe answers, and the original's own call decides local or posted.
			const forwarding: Readonly<{ checkCurrent(): Promise<unknown> }> = Object.freeze({
				checkCurrent: function (this: unknown): Promise<unknown> {
					return original.checkCurrent.call(this === forwarding ? original : undefined);
				},
			});
			probe = forwarding;
		}
		if (probe !== undefined && typeof result.value === "object" && result.value !== null)
			this.probes.set(result.value, Object.freeze({ probe, snapshot: encodeImage(result.value) }));
		this.statistics.localImages++;
		return Promise.resolve(result);
	}

	/**
	 * Row 204: answers a snapshot probe's checkCurrent here when its snapshot still answers.
	 * @param handle - The probe's checkCurrent handle.
	 * @returns The success answer, or undefined (the call is posted).
	 */
	localProbeCheck(handle: number): Promise<unknown> | undefined {
		const entry = this.probeChecks.get(handle);
		if (entry === undefined) return undefined;
		const snapshot = this.snapshots.get(entry.store);
		if (snapshot === undefined || snapshot.gen !== entry.gen || !this.snapshotAnswers(entry.store, snapshot))
			return undefined;
		this.statistics.localProbeChecks++;
		return Promise.resolve(Object.freeze({ ok: true, value: null }));
	}

	/**
	 * Row 208: the memo entry a pure read would use or fill: its store's snapshot answers when `answering`, else only
	 * the grant and the store's epoch are checked (a read may be posted while others are in flight).
	 * @param handle - The member's handle.
	 * @param self - Whether it is called on its own facade.
	 * @param args - The call's arguments.
	 * @returns The read (with the snapshot) or undefined.
	 */
	private memoRead(
		handle: number,
		self: boolean,
		args: readonly unknown[]
	): Readonly<{ snapshot: Snapshot; store: number; read: MemoRead }> | undefined {
		if (!this.pureHandles.has(handle) || this.imageHandles.has(handle)) return undefined;
		const store = this.storeOf.get(handle);
		const snapshot = store === undefined ? undefined : this.snapshots.get(store);
		const state = store === undefined ? undefined : this.storeStates.get(store);
		if (
			store === undefined ||
			snapshot === undefined ||
			state === undefined ||
			this.dead !== undefined ||
			!this.grants.has(snapshot.check) ||
			state.epoch !== snapshot.epoch
		)
			return undefined;
		let image: Image;
		try {
			image = encodeImage(args);
		} catch {
			return undefined;
		}
		if (!plainImage(image)) return undefined;
		const kept = snapshot.reads.find(
			(read) => read.handle === handle && read.self === self && sameImage(read.args, image)
		);
		return { snapshot, store, read: kept ?? { gen: snapshot.gen, handle, self, args: image } };
	}

	/**
	 * Row 208: answers a pure read from its store's snapshot memo when the snapshot still answers.
	 * @param handle - The member's handle.
	 * @param self - Whether it is called on its own facade.
	 * @param args - The call's arguments.
	 * @returns The answer (a fresh decode, as a reply gives), or undefined (the call is posted).
	 */
	localRead(handle: number, self: boolean, args: readonly unknown[]): Promise<unknown> | undefined {
		if (this.snapshots.size === 0) return undefined;
		const found = this.memoRead(handle, self, args);
		if (found === undefined || found.read.value === undefined || !this.snapshotAnswers(found.store, found.snapshot))
			return undefined;
		let value: unknown;
		try {
			value = decodeImage(found.read.value, {
				fn: () => {
					throw new TypeError("DURABLE_SNAPSHOT_FUNCTION");
				},
			});
		} catch {
			return undefined;
		}
		this.statistics.localReads++;
		return Promise.resolve(value);
	}

	/**
	 * Row 204: takes a snapshot for a store from an acquisition's or a posted image read's reply.
	 * @param store - The store.
	 * @param check - The granted hold's check handle.
	 * @param epoch - The store's epoch when the call was posted (the snapshot is void if it moved since).
	 * @param objectId - The image's object.
	 * @param result - The decoded image result.
	 * @param probe - The decoded probe captured for it.
	 * @param probeDelivered - Whether the probe already went out with the reply's own result.
	 */
	private takeSnapshot(
		store: number,
		check: number,
		epoch: number,
		objectId: string,
		result: unknown,
		probe: unknown,
		probeDelivered: boolean
	): void {
		if ((result as { ok?: unknown } | null | undefined)?.ok !== true) return;
		let image: Image;
		try {
			image = encodeImage(result);
		} catch {
			return;
		}
		const checkCurrent = (probe as { checkCurrent?: unknown } | null | undefined)?.checkCurrent;
		const gen = ++this.snapshotGen;
		const usable =
			typeof checkCurrent === "function" ? (probe as Readonly<{ checkCurrent(): Promise<unknown> }>) : undefined;
		this.snapshots.set(store, { check, epoch, gen, objectId, image, probe: usable, probeDelivered, reads: [] });
		const probeHandle = usable === undefined ? undefined : this.handleOf.get(usable.checkCurrent);
		if (probeHandle !== undefined) this.probeChecks.set(probeHandle, { store, gen });
	}

	/**
	 * Row 252 (formal/durable-hold-snapshot.qnt, revision seed): seeds a fresh acquisition snapshot's memo with the
	 * store's revision-stamped pure reads whose revision equals the one the worker read under the hold's lock. Equal
	 * readings on the store connection prove no connection committed between that read and the lock, so the read
	 * answered exactly what the hold froze; the memo then answers it under row 208's rules (grant, quiet, nothing in
	 * flight). Reads of any other revision are not seeded (they are posted).
	 * @param store - The store.
	 * @param rev - The acquisition's revision under the lock, as shipped.
	 */
	private seedSnapshot(store: number, rev: unknown): void {
		const snapshot = this.snapshots.get(store);
		const candidates = this.seeds.get(store);
		if (snapshot === undefined || candidates === undefined || snapshot.reads.length !== 0) return;
		for (const seed of candidates) {
			if (snapshot.reads.length >= SNAPSHOT_MEMO_MAX) break;
			if (!sameRevision(seed.rev, rev)) continue;
			snapshot.reads.push({
				gen: snapshot.gen,
				handle: seed.handle,
				self: seed.self,
				args: seed.args,
				value: seed.value,
			});
			this.statistics.seededReads++;
		}
	}

	/**
	 * Row 260: registers a delivered control read (`{ok: true, value: read}` whose rows the reply delivered) as a view:
	 * every member handle maps to it.
	 * @param result - The decoded acquisition result.
	 * @param store - Its store.
	 */
	private registerView(result: unknown, store: number | undefined): void {
		const answer = result as { ok?: unknown; value?: unknown } | null | undefined;
		const read =
			answer?.ok === true && typeof answer.value === "object" && answer.value !== null ? answer.value : undefined;
		const rows = read === undefined ? undefined : this.rowsStates.get(read);
		const releaseFn = (read as { release?: unknown } | undefined)?.release;
		const release = isImageFunction(releaseFn) ? this.handleOf.get(releaseFn) : undefined;
		if (read === undefined || rows === undefined || release === undefined) return;
		const view: ControlView = { rows, release, store, calls: 0, released: false };
		for (const member of Object.values(read)) {
			const handle = typeof member === "function" ? this.handleOf.get(member) : undefined;
			if (handle !== undefined) this.controlViews.set(handle, view);
		}
	}

	/**
	 * Row 260 (formal/durable-control-read.qnt): answers a control read's release here. The store's release marks the
	 * view released (its rows unreadable) and joins its CAS, which has settled (no member call on the view is in
	 * flight); it never fails and touches no file. The release still runs in the worker, sent now without a reply, so
	 * it precedes every later message (a later member call on the view answers "released" as before).
	 * @param view - The view.
	 * @param self - Whether the release was called on its own view.
	 * @returns The release's answer.
	 */
	localRelease(view: ControlView, self: boolean): Promise<undefined> {
		const again = view.released;
		view.released = true;
		view.rows.alive = false;
		this.statistics.localReleases++;
		if (again) return Promise.resolve(undefined);
		if (traceOn)
			traceRecords.push({
				id: 0,
				op: "release",
				local: "release",
				post: performance.timeOrigin + performance.now(),
				inflight: this.inFlight,
				phase: String((globalThis as { __durTracePhase?: unknown }).__durTracePhase ?? ""),
				store: view.store,
				...traceSite(),
			});
		const drops = this.takeDrops();
		this.post({ t: "release", s: this.session, h: view.release, self, ...(drops === undefined ? {} : { drops }) });
		return Promise.resolve(undefined);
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
		this.controlViews.delete(handle);
		this.storeOf.delete(handle);
		this.probeChecks.delete(handle);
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

	private begin(
		rows: RowsState | undefined,
		send: (id: number) => void,
		mark?: (pending: Pending) => void
	): Promise<unknown> {
		if (this.dead !== undefined) return Promise.reject(this.dead);
		if (this.inFlight >= DURABLE_HOST_MAX_IN_FLIGHT) return Promise.reject(new RangeError("DURABLE_HOST_QUEUE_FULL"));
		const id = this.nextId++;
		this.statistics.calls++;
		if (debugWaits) debugStacks.set(id, deepDiagnosticStack());
		if (sqlListener !== undefined) {
			sqlCallStacks.set(id, deepDiagnosticStack());
			if (sqlPostTag !== undefined) sqlCallTags.set(id, sqlPostTag());
		}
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
			const entry: Pending = { resolve, reject, rows };
			mark?.(entry);
			this.pending.set(id, entry);
			if (this.inFlight++ === 0) this.worker.ref(); // an unacknowledged operation keeps the process alive
			if (rows !== undefined) rows.inflight++;
			const sent = performance.now();
			try {
				send(id);
				if (entry.view !== undefined) entry.view.calls++;
				if (entry.store !== undefined) {
					// Row 204: a non-pure call moves the store's epoch (ends its snapshot); a pure read is awaited.
					const state = this.stateOf(entry.store);
					if (entry.pure === true) state.pureInflight++;
					else state.epoch++;
					entry.epoch = state.epoch;
				}
				const cost = performance.now() - sent;
				this.statistics.postMs += cost;
				if (opStatsOn) this.postCost.set(id, cost);
			} catch (error) {
				this.pending.delete(id);
				this.settled(rows);
				if (entry.store !== undefined && entry.epoch !== undefined && entry.pure === true)
					this.stateOf(entry.store).pureInflight--;
				reject(error);
			}
		});
	}

	private settled(rows: RowsState | undefined): void {
		if (rows !== undefined) rows.inflight--;
		if (--this.inFlight === 0 && this.dead === undefined) this.worker.unref();
	}

	open(family: DurableFamily, args: readonly unknown[]): Promise<unknown> {
		const opts = args[0] as { primaryFilename?: unknown; filename?: unknown } | undefined;
		const file =
			typeof opts?.primaryFilename === "string"
				? opts.primaryFilename
				: typeof opts?.filename === "string"
					? opts.filename
					: "";
		return this.begin(undefined, (id) => {
			this.storeCalls.set(id, { calls: 1, file });
			if (traceOn) {
				const record = traceById.get(id);
				if (record !== undefined) {
					record.store = id;
					record.file = file;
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
		return this.begin(
			rows,
			(id) => {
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
			},
			(pending) => {
				pending.view = this.controlViews.get(handle);
				const store = this.storeOf.get(handle);
				if (store === undefined) return;
				const storeEntry = this.storeCalls.get(store);
				if (storeEntry !== undefined) storeEntry.calls++;
				pending.store = store;
				pending.pure = this.pureHandles.has(handle);
				// Row 208: a pure read posted while the snapshot stands may fill its memo from an ok reply.
				if (pending.pure && rows === undefined && this.snapshots.has(store)) {
					const found = this.memoRead(handle, self, args);
					if (found !== undefined && found.read.value === undefined) pending.memo = found.read;
				}
				// Row 252: a pure read's plain arguments, kept for its reply's seed candidate.
				if (pending.pure && rows === undefined && !this.imageHandles.has(handle)) {
					try {
						const image = encodeImage(args);
						if (plainImage(image)) {
							pending.seedArgs = image;
							pending.seedHandle = handle;
							pending.seedSelf = self;
						}
					} catch {
						/* Not a seed candidate. */
					}
				}
				if (this.imageHandles.has(handle))
					try {
						pending.objectId = captureJournalRetirementObject(args[0]);
					} catch {
						/* A malformed input: its reply never re-arms a snapshot. */
					}
			}
		);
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
		if (traceOn) {
			const record = traceById.get(message.id);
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
		sqlCallTags.delete(message.id);
		if (pending === undefined) return;
		this.pending.delete(message.id);
		this.settled(pending.rows);
		if (pending.view !== undefined) pending.view.calls--;
		if (pending.rows !== undefined && message.alive !== undefined) pending.rows.alive = message.alive;
		if (message.adapt !== undefined) {
			for (const handle of message.adapt.turns) this.turns.add(handle);
			for (const handle of message.adapt.pure ?? []) this.pureHandles.add(handle);
			if (message.adapt.image !== undefined) this.imageHandles.add(message.adapt.image);
			if (message.adapt.probeCapture !== undefined) this.probeCaptures.add(message.adapt.probeCapture);
			if (message.adapt.close !== undefined) this.closes.add(message.adapt.close);
		}
		let root: { v?: unknown; p?: unknown };
		try {
			this.decodingStore = pending.store ?? message.id;
			root = this.decode(message.image, message.rows) as { v?: unknown; p?: unknown };
		} catch (error) {
			return pending.reject(error);
		} finally {
			this.decodingStore = undefined;
		}
		const settledStore = pending.store === undefined ? undefined : this.storeStates.get(pending.store);
		if (pending.store !== undefined && settledStore !== undefined && pending.pure === true) {
			settledStore.pureInflight--;
			// A pure read that answered anything but ok may have poisoned the store: its snapshot ends.
			if (!message.ok || !pureAnsweredOk(root.v)) settledStore.epoch++;
			// Row 208: an ok reply of a read posted under the snapshot that still stands enters its memo.
			const memo = pending.memo;
			const snapshot = this.snapshots.get(pending.store);
			if (
				memo !== undefined &&
				message.ok &&
				message.rows === undefined &&
				root.p === undefined &&
				snapshot !== undefined &&
				snapshot.gen === memo.gen &&
				snapshot.reads.length < SNAPSHOT_MEMO_MAX &&
				this.dead === undefined &&
				this.grants.has(snapshot.check) &&
				settledStore.epoch === snapshot.epoch &&
				!snapshot.reads.some(
					(read) => read.handle === memo.handle && read.self === memo.self && sameImage(read.args, memo.args)
				)
			)
				try {
					const value = encodeImage(root.v);
					if (plainImage(value)) {
						memo.value = value;
						snapshot.reads.push(memo);
					}
				} catch {
					/* Not kept: the next read is posted. */
				}
			// Row 252: an ok answer the worker bracketed with an unchanged revision is a seed candidate for this store's
			// next granted snapshot (used only when the acquisition's revision under the lock equals it).
			const args = pending.seedArgs;
			const seedHandle = pending.seedHandle;
			const seedStore = pending.store;
			if (
				args !== undefined &&
				seedHandle !== undefined &&
				seedStore !== undefined &&
				message.ok &&
				message.rev !== undefined &&
				message.rows === undefined &&
				root.p === undefined &&
				this.dead === undefined &&
				pureAnsweredOk(root.v)
			)
				try {
					const value = encodeImage(root.v);
					if (plainImage(value)) {
						const handle = seedHandle;
						const kept = (this.seeds.get(seedStore) ?? []).filter(
							(seed) => !(seed.handle === handle && seed.self === pending.seedSelf && sameImage(seed.args, args))
						);
						kept.push(Object.freeze({ handle, self: pending.seedSelf === true, args, value, rev: [...message.rev] }));
						this.seeds.set(seedStore, kept.slice(-SEED_CANDIDATES_MAX));
					}
				} catch {
					/* Not a seed candidate. */
				}
		}
		if (!message.ok) return pending.reject(root.v);
		const result = root.v as { ok?: unknown; value?: unknown } | undefined;
		// Row 260: a delivered control read becomes a view.
		if (message.rows !== undefined) this.registerView(root.v, pending.store);
		if (root.p !== undefined && result?.ok === true && typeof result.value === "object" && result.value !== null)
			this.probes.set(result.value, Object.freeze({ probe: root.p, snapshot: encodeImage(result.value) }));
		// Route A: only an acquisition's reply grants, so no release of this hold can have been posted before it.
		if (message.hold !== undefined && this.dead === undefined) {
			const { id, check, release } = message.hold;
			this.grants.set(check, Object.freeze({ hold: id, release, store: pending.store }));
			this.grantByHold.set(id, check);
			this.grantByRelease.set(release, check);
		}
		// Row 204: an acquisition's snapshot, or a posted image read's reply under the store's standing grant.
		if (this.dead === undefined && pending.store !== undefined && pending.epoch !== undefined) {
			const shipped = (root as { s?: { o?: unknown; v?: unknown; p?: unknown } }).s;
			if (message.hold !== undefined) {
				this.holdOfStore.set(pending.store, message.hold.check);
				if (shipped !== undefined && typeof shipped.o === "string") {
					this.takeSnapshot(pending.store, message.hold.check, pending.epoch, shipped.o, shipped.v, shipped.p, false);
					this.seedSnapshot(pending.store, (shipped as { r?: unknown }).r);
				}
			} else if (pending.objectId !== undefined) {
				const check = this.holdOfStore.get(pending.store);
				if (check !== undefined && this.grants.has(check))
					this.takeSnapshot(pending.store, check, pending.epoch, pending.objectId, root.v, root.p, true);
			}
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
	): Readonly<{ fn: ImageFunction; fresh: boolean }> {
		const known = this.mirrors.get(handle);
		const alive = known?.ref.deref();
		if (known !== undefined && alive !== undefined && !known.reported) return { fn: alive, fresh: false };
		if (known !== undefined) this.report(handle, known);
		const fn = this.build(handle, home, rows);
		if (this.decodingStore !== undefined && !this.storeOf.has(handle)) this.storeOf.set(handle, this.decodingStore);
		const entry: MirrorEntry = { ref: new WeakRef(fn), received: 0, reported: false };
		this.mirrors.set(handle, entry);
		this.handleOf.set(fn, handle);
		this.finalizer.register(fn, { handle, entry });
		return { fn, fresh: true };
	}

	private build(handle: number, home: () => object | undefined, rows: ReplyMessage["rows"]): ImageFunction {
		const probes = this.probes;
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
				const entry = probes.get(observation);
				if (entry === undefined) return undefined;
				probes.delete(observation);
				return sameImage(encodeImage(observation), entry.snapshot) ? entry.probe : undefined;
			};
		const turn = this.turns.has(handle),
			close = this.closes.has(handle),
			image = this.imageHandles.has(handle);
		let closing: Promise<undefined> | undefined;
		const invoke = (receiver: unknown, args: unknown[]): Promise<unknown> => {
			// Row 260: a control read's release with no member call on its view in flight answers here.
			const view = this.controlViews.get(handle);
			if (view !== undefined && handle === view.release && this.dead === undefined && view.calls === 0)
				return this.localRelease(view, receiver !== undefined && receiver === home());
			// Route A: a granted hold's check answers success here; its release or the store's close drops grants first.
			if (this.dead === undefined) {
				if (this.grants.has(handle)) {
					this.statistics.localChecks++;
					return Promise.resolve(undefined);
				}
				const granted = this.grantByRelease.get(handle);
				if (granted !== undefined) this.ungrant(granted);
				if (close) this.ungrantStore(this.storeOf.get(handle));
				// Row 204: a snapshot probe's checkCurrent on its own probe object.
				if (receiver !== undefined && receiver === home()) {
					const local = this.localProbeCheck(handle);
					if (local !== undefined) return local;
				}
			}
			const owner = home();
			const self = owner !== undefined && receiver === owner;
			const rowsState = self ? this.rowsStates.get(owner) : undefined;
			const send = (): Promise<unknown> => this.invoke(handle, self, rowsState, args);
			// Close is one stable promise per store; a native close failure (an idle connection's,
			// rule C1) crosses as the close reply's error and rejects it, as the inline store's close does.
			if (close) return (closing ??= send().then(() => undefined));
			// Row 204: the image reader answers from the store's snapshot when it still answers (after the host turn);
			// row 208: a pure read from the snapshot's memo.
			const answer = image
				? (): Promise<unknown> => this.localImage(handle, args[0]) ?? send()
				: (): Promise<unknown> => this.localRead(handle, self, args) ?? send();
			if (turn) {
				const wait = backgroundSliceTurn();
				if (wait !== undefined) return wait.then(answer);
			}
			return answer();
		};
		return function remote(this: unknown, ...args: unknown[]): Promise<unknown> {
			return invoke(this, args);
		};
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
		localImages: number;
		localProbeChecks: number;
		localReads: number;
		seededReads: number;
		localReleases: number;
		workerUrl: string;
		ops: Readonly<Record<string, Readonly<{ calls: number; postMs: number; replyMs: number; nodes: number }>>>;
		callsByStore: Readonly<Record<string, Readonly<{ calls: number; file: string }>>>;
	}>
> {
	const target = host();
	const workerUrl = await target.ready;
	const ops = Object.fromEntries([...target.opStatistics].map(([op, entry]) => [op, { ...entry }]));
	const callsByStore = Object.fromEntries(
		[...target.storeCalls].map(([store, entry]) => [String(store), Object.freeze({ ...entry })])
	);
	return Object.freeze({ ...target.statistics, workerUrl, ops, callsByStore });
}
