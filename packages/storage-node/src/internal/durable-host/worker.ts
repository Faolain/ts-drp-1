/**
 * The durable worker (durability E, decision row 200): the one thread per process that owns every
 * SQLite connection the durable host opens, so a synchronous FULL commit and its fsync never run on
 * the JS thread.
 *
 * Each message is dispatched the moment it arrives, in posting order: the store method is invoked
 * synchronously inside the message handler, exactly as the JS thread would have invoked it, and the
 * reply is posted when its promise settles. A store's synchronous SQLite transaction therefore runs
 * whole inside one handler, and the reply (the acknowledgement) is posted only after its COMMIT
 * returned, which in WAL with synchronous=FULL means after the commit is durable.
 *
 * Loaded only through the package export map ("@ts-drp/storage-node/durable-worker").
 */
import { encodeJournalRetirementControl } from "@ts-drp/live-journal";
import { AsyncLocalStorage } from "node:async_hooks";
import { DatabaseSync, StatementSync } from "node:sqlite";
import { isMainThread, parentPort, workerData } from "node:worker_threads";

import {
	type createNodeDurableLiveJournalStore,
	createNodeDurableLiveJournalStoreWithHooks,
} from "../../live-journal.js";
import { linkHoldView, provenHoldWatch } from "../native-read-reservation.js";
import { decodeImage, encodeImage, type Image, type ImageFunction, isImageFunction } from "./codec.js";
import {
	DURABLE_HOST_PROTOCOL,
	type DurableFaultPoint,
	type DurableSqlFaultRule,
	type DurableSqlMethod,
	type HostMessage,
	type WorkerMessage,
} from "./protocol.js";

type Entry = { readonly fn: ImageFunction; readonly home: object | undefined; sent: number };
type JournalFacade = ReturnType<typeof createNodeDurableLiveJournalStore>;
type ReplyMessage = Extract<WorkerMessage, { t: "reply" }>;
type Extras = Partial<Pick<ReplyMessage, "adapt" | "rows" | "alive" | "hold" | "op" | "rev">>;
/** Row 252: a store connection's revision reader (LiveJournalWorkerHooks.exposeRevision). */
type RevisionReader = () => readonly [number, number, number] | undefined;
const sameRevision = (a: readonly number[] | undefined, b: readonly number[] | undefined): boolean =>
	a !== undefined &&
	b !== undefined &&
	a.length === 3 &&
	b.length === 3 &&
	a[0] === b[0] &&
	a[1] === b[1] &&
	a[2] === b[2];
/** Row 204: the retirement image read in a granted acquisition's own worker turn (result and captured probe). */
type HoldSnapshot = Readonly<{
	objectId: string;
	value: unknown;
	probe: unknown;
	rev?: readonly [number, number, number];
}>;
// Measurement only: name each call's member in its reply (the host aggregates its messaging cost by member).
const opStats = process.env.TS_DRP_DURABLE_OPSTATS === "1" || process.env.TS_DRP_DURABLE_TRACE === "1";
// Measurement only: absolute dispatch and settle times of each call in its reply.
const traceTimes = process.env.TS_DRP_DURABLE_TRACE === "1";
const dispatched = new Map<number, number>();
const now = (): number => performance.timeOrigin + performance.now();
type RowsView = { readExactCanonicalRows(): readonly Uint8Array[] };

/** Facade members whose JS-side call first takes the background lane's host turn, as the store does. */
const TURN_METHODS = new Set([
	"readPage",
	"readReplay",
	"recordClosedMembershipAtImage",
	"readClosedMembership",
	"readRetirementImage",
	"acquireRetirementControl",
	"acquireNativeReadReservation",
]);

/**
 * Row 204 (formal/durable-hold-snapshot.qnt): facade members that are pure reads: they change no retirement image,
 * lease or hold state and poison the store only when they answer a failure. A call of one of them does not end a
 * hold's snapshot on the JS side once it answered ok.
 */
const PURE_READ_METHODS = new Set([
	"readiness",
	"readPage",
	"readReplay",
	"readSignedAnchorEnvelope",
	"readAnchorPreimage",
	"readClosedMembership",
]);

/** Facade members that always write the journal file (each begins BEGIN IMMEDIATE on the store connection). */
const WRITER_METHODS = new Set([
	"appendAccepted",
	"appendAcceptedLocalBatch",
	"installEpochAnchor",
	"installGenesis",
	"importHistoricalAnchor",
	"recordClosedMembership",
]);

/**
 * One FIFO of journal writers in this thread (model durable-off-thread.qnt, durableOffThreadInterleave,
 * mode fifo). On the JS thread a room flow's whole read reservation and each journal write settled in the
 * caller's job, so they never met. Through the worker every journal await is a task boundary, and two
 * flows' holds, or a hold and another flow's write, can overlap: the owner's single slot then refused the
 * second acquisition (NATIVE_READ_RESERVATION_BUSY), and a write's BEGIN IMMEDIATE met this thread's own
 * reservation, whose busy handler sleeps the only thread that could release it.
 *
 * Here a read reservation acquisition (a hold, from its BEGIN IMMEDIATE to its ROLLBACK) and a write
 * operation (from its invocation until it settles) start in arrival order: a write once no hold is held,
 * a hold once no hold is held and no write is in flight, and never past an earlier waiting writer. The
 * next writer is granted only after the holder's native ROLLBACK returned. No timer and no refusal: the
 * exclusion itself is still SQLite's BEGIN IMMEDIATE (G12); this only orders who attempts it.
 *
 * Assumption, the base's own: a holder never waits for a later journal writer before it releases. On the
 * JS thread a nested acquisition was refused at once by the owner's single slot, and a write during the
 * flow's own hold failed SQLITE_BUSY after busy_timeout, so no successful path does either.
 */
class JournalWriterQueue {
	#held = false;
	#writes = 0;
	readonly #waiting: Array<
		Readonly<{ start(): void }> & {
			readonly hold: boolean;
			readonly id: number;
			readonly since: number;
			reported?: boolean;
		}
	> = [];
	/** Diagnostics: the message id of the call being dispatched, and of the current hold's acquisition. */
	static dispatching = 0;
	/**
	 * Diagnostics (TS_DRP_DURABLE_DEBUG_WAITS): an acquisition arrived while this store's hold is open; reports
	 * both call ids and, in the inventory mode, answers "refuse" (the base's single-slot refusal) instead of
	 * queueing, so a nested acquisition cannot hang the run that inventories it.
	 */
	static onOverlap: ((id: number, holder: number | undefined) => "queue" | "refuse") | undefined;
	/** Diagnostics: an overlapped acquisition was granted after `waitedMs` (another flow's hold, not a self-wait). */
	static onGranted: ((id: number, waitedMs: number) => void) | undefined;
	holder: number | undefined;
	/** Test statistics: writers that waited, and the longest wait (ms). */
	parked = 0;
	maxWaitMs = 0;

	/**
	 * Runs one write operation in FIFO order.
	 * @param operation - The store's own write, invoked once its turn comes.
	 * @returns The operation's own result.
	 */
	write(operation: () => unknown): Promise<unknown> {
		return this.#enter(false, () => {
			this.#writes++;
			let result: Promise<unknown>;
			try {
				result = Promise.resolve(operation());
			} catch (error) {
				result = Promise.reject(error as Error);
			}
			const done = (): void => {
				this.#writes--;
				this.#pump();
			};
			result.then(done, done);
			return result;
		});
	}

	/**
	 * The retirement control's birth write (row 202, formal/durable-birth-gate.qnt): a synchronous BEGIN IMMEDIATE
	 * section run as one FIFO writer, so behind a hold it waits for the ROLLBACK instead of sleeping this thread in
	 * the busy handler. Diagnostics (TS_DRP_DURABLE_DEBUG_WAITS) report one that meets an open hold; the inventory
	 * mode refuses it at once, as the base's busy failure would have.
	 * @param write - The store's own birth section.
	 * @returns Its result.
	 */
	birth<T>(write: () => T): Promise<T> {
		if (this.#held && JournalWriterQueue.onOverlap?.(JournalWriterQueue.dispatching, this.holder) === "refuse")
			return Promise.reject(new Error("SQLITE_BUSY: retirement control birth during an open hold"));
		return this.write(write) as Promise<T>;
	}

	/**
	 * Takes one read reservation in FIFO order; its release frees the queue after the native ROLLBACK.
	 * @param acquire - The store's own acquisition.
	 * @returns The store's lease, whose release also frees the next writer.
	 */
	hold<L extends Readonly<{ check(): Promise<void>; release(): Promise<void> }>>(
		acquire: () => Promise<L>
	): Promise<L> {
		const id = JournalWriterQueue.dispatching;
		const overlapped = this.#held && JournalWriterQueue.onOverlap !== undefined;
		if (overlapped && JournalWriterQueue.onOverlap?.(id, this.holder) === "refuse")
			return Promise.reject(new Error("NATIVE_READ_RESERVATION_BUSY"));
		const since = performance.now();
		return this.#enter(true, async () => {
			if (overlapped) JournalWriterQueue.onGranted?.(id, performance.now() - since);
			this.#held = true;
			this.holder = id;
			let lease: L;
			try {
				lease = await acquire();
			} catch (error) {
				this.#free();
				throw error;
			}
			let released: Promise<void> | undefined;
			const view = Object.freeze({
				check: () => lease.check(),
				release: (): Promise<void> =>
					(released ??= (async (): Promise<void> => {
						try {
							await lease.release();
						} finally {
							this.#free();
						}
					})()),
			});
			// Route A (row 201): release() calls the lease's release synchronously (its first await is on it).
			linkHoldView(view, lease);
			return view as unknown as L;
		});
	}

	#enter<T>(hold: boolean, start: () => Promise<T>): Promise<T> {
		if (this.#waiting.length === 0 && this.#may(hold)) return start();
		const since = performance.now();
		this.parked++;
		return new Promise<T>((resolve, reject) => {
			this.#waiting.push({
				hold,
				id: JournalWriterQueue.dispatching,
				since,
				start: () => {
					this.maxWaitMs = Math.max(this.maxWaitMs, performance.now() - since);
					start().then(resolve, reject);
				},
			});
		});
	}

	/**
	 * Diagnostics: writers parked longer than `ms`, each reported once.
	 * @param ms - The report threshold.
	 * @returns Their call ids (empty when none is new).
	 */
	stuck(ms: number): number[] {
		const now = performance.now();
		const late = this.#waiting.filter((entry) => !entry.reported && now - entry.since > ms);
		for (const entry of late) entry.reported = true;
		return late.map((entry) => entry.id);
	}

	#may(hold: boolean): boolean {
		return !this.#held && (!hold || this.#writes === 0);
	}

	#free(): void {
		this.#held = false;
		this.#pump();
	}

	#pump(): void {
		while (this.#waiting.length > 0 && this.#may(this.#waiting[0].hold)) {
			const next = this.#waiting.shift();
			if (next === undefined) return;
			next.start();
			if (next.hold) return;
		}
	}
}

/** Row 205: the largest first page a replay ships with its readiness (the replay sites read pages of 128). */
const DURABLE_REPLAY_FIRST_PAGE_MAX = 128;

/**
 * Row 205 (formal/durable-pipelined-read.qnt): a replay's readiness and, when it is ready, its first page
 * ({afterSequence: null, limit: min(firstLimit, rowCount)}, or limit 1 for an empty journal) as one operation. The
 * page runs as the readiness's continuation in this worker turn (both answer in the caller's task: SQLite is
 * synchronous here), so no other operation of the store and no writer of the file can fall between them: exactly
 * the two calls placed adjacently, each answering what it answers alone.
 * @param store - The journal store.
 * @param input - {scope, firstLimit}.
 * @returns The readiness result and, when available, the first page and limit.
 */
async function readReplay(store: JournalFacade, input: unknown): Promise<unknown> {
	const { scope, firstLimit } = (input ?? {}) as { scope?: unknown; firstLimit?: unknown };
	if (
		typeof firstLimit !== "number" ||
		!Number.isSafeInteger(firstLimit) ||
		firstLimit < 1 ||
		firstLimit > DURABLE_REPLAY_FIRST_PAGE_MAX
	)
		throw new TypeError("malformed-input");
	const readiness = await store.readiness({ scope } as Parameters<JournalFacade["readiness"]>[0]);
	if (readiness.ok !== true || readiness.ready !== true) return Object.freeze({ readiness });
	const limit = readiness.rowCount === 0 ? 1 : Math.min(firstLimit, readiness.rowCount);
	const firstPage = await store.readPage({
		afterSequence: null,
		limit,
		scope,
		snapshot: readiness.snapshot,
	} as Parameters<JournalFacade["readPage"]>[0]);
	return Object.freeze({ readiness, firstPage, limit });
}

/**
 * Row 208 (formal/durable-membership-cas.qnt): the retirement image read, then, when it answered ok, the store's
 * ordered recordClosedMembership with the expected image derived from that answer alone (its digest and its control's
 * canonical bytes), as the JS sites compute it. The record still waits in the writer FIFO and still carries the CAS,
 * so a writer between the two is refused exactly as in the two-call form; only the JS turn between them (in which the
 * sites run nothing) is gone.
 * @param store - The journal store (its own image reader).
 * @param record - The FIFO-ordered recordClosedMembership.
 * @param input - {objectId, scope, exactCanonicalMembershipBytes}.
 * @returns The image status and, on success, the membership result.
 */
async function recordClosedMembershipAtImage(
	store: JournalFacade,
	record: ImageFunction,
	input: unknown
): Promise<unknown> {
	const { objectId, scope, exactCanonicalMembershipBytes } = (input ?? {}) as {
		objectId?: unknown;
		scope?: unknown;
		exactCanonicalMembershipBytes?: unknown;
	};
	if (store.readRetirementImage === undefined) throw new TypeError("missing journal image reader");
	const image = await store.readRetirementImage({ objectId } as Parameters<
		NonNullable<JournalFacade["readRetirementImage"]>
	>[0]);
	if (image.ok !== true) return Object.freeze({ image });
	const recorded: unknown = await Reflect.apply(record, undefined, [
		{
			scope,
			exactCanonicalMembershipBytes,
			expectedNativeImage: {
				imageDigest: image.value.image.imageDigest,
				controlBytes: image.value.control === null ? null : encodeJournalRetirementControl(image.value.control),
			},
		},
	]);
	return Object.freeze({ image: Object.freeze({ ok: true }), recorded });
}

/**
 * The journal facade with its writers ordered by `queue`: read reservation acquisitions and the
 * always-writing members. Everything else is the store's own frozen facade member.
 * @param store
 * @param queue
 */
function orderJournalWriters(store: JournalFacade, queue: JournalWriterQueue): JournalFacade {
	const ordered: Record<string, unknown> = { ...store };
	for (const name of WRITER_METHODS) {
		const member = (store as unknown as Record<string, unknown>)[name];
		if (typeof member === "function")
			ordered[name] = (...args: unknown[]): Promise<unknown> => queue.write(() => Reflect.apply(member, store, args));
	}
	const acquire = store.acquireNativeReadReservation;
	ordered.acquireNativeReadReservation = (input: Readonly<{ objectId: string }>): ReturnType<typeof acquire> =>
		queue.hold(() => acquire(input));
	ordered.readReplay = (input: unknown): Promise<unknown> => readReplay(store, input);
	const record = ordered.recordClosedMembership;
	if (typeof store.readRetirementImage === "function" && isImageFunction(record))
		ordered.recordClosedMembershipAtImage = (input: unknown): Promise<unknown> =>
			recordClosedMembershipAtImage(store, record, input);
	return Object.freeze(ordered) as unknown as JournalFacade;
}

function start(): void {
	if (isMainThread || parentPort === null) throw new Error("DURABLE_WORKER_MAIN_THREAD");
	const port = parentPort;
	const data = workerData as
		| Readonly<{ session?: unknown; testControls?: unknown; commitShared?: unknown; runGateShared?: unknown }>
		| undefined;
	const session = typeof data?.session === "string" ? data.session : "";
	const testControls = data?.testControls === true;
	let greeted = false;

	// Handles of functions that crossed to the JS thread, each with the object it was found on (its
	// receiver when the JS side calls it on that object's mirror). `sent` counts crossings; the JS
	// side returns the count it received when its mirror is collected (G21: the table stays bounded
	// by what the JS thread still holds).
	let nextHandle = 1;
	const handles = new Map<number, Entry>();
	const byFn = new Map<ImageFunction, number>();
	const register = (fn: ImageFunction, home: object | undefined): number => {
		const known = byFn.get(fn);
		if (known !== undefined) {
			const entry = handles.get(known);
			if (entry === undefined) throw new Error("missing durable handle");
			entry.sent++;
			return known;
		}
		const handle = nextHandle++;
		handles.set(handle, { fn, home, sent: 1 });
		byFn.set(fn, handle);
		return handle;
	};
	const drop = (drops: readonly (readonly [number, number])[] | undefined): void => {
		for (const [handle, count] of drops ?? []) {
			const entry = handles.get(handle);
			if (entry === undefined) continue;
			entry.sent -= count;
			if (entry.sent <= 0) {
				handles.delete(handle);
				byFn.delete(entry.fn);
			}
		}
	};
	const decode = (image: Image): unknown =>
		decodeImage(image, {
			fn: (handle) => {
				const entry = handles.get(handle);
				// A JS-thread callback cannot run here; the store refuses it as it refuses any bad input.
				return entry === undefined
					? {
							fn: (): never => {
								throw new TypeError("DURABLE_REMOTE_CALLBACK_UNSUPPORTED");
							},
							fresh: true,
						}
					: { fn: entry.fn, fresh: false };
			},
		});

	// Members the JS side answers synchronously: the facade's probe capture (captured here, eagerly,
	// for each delivered observation) and a control read's exact rows (captured at delivery; after
	// each call on that read, `alive` reports whether they are still readable).
	const kinds = new Map<ImageFunction, "readImage" | "acquireControl" | "acquireHold">();
	// Row 260 (formal/durable-control-read.qnt): the release member of each delivered retirement control read.
	const controlReleases = new WeakSet<ImageFunction>();
	// Route A (row 201): ids of granted holds, each pushed ("unhold") at its first state-changing event.
	let nextHold = 1;
	// Each journal store's writers in FIFO order (one queue per store: a hold excludes writers of its own file
	// only), the queue of each facade member, and a delivered control read's members that always write (every
	// member but its synchronous exact-rows read runs the store's BEGIN IMMEDIATE compare).
	const queues: JournalWriterQueue[] = [];
	const memberQueues = new WeakMap<ImageFunction, JournalWriterQueue>();
	// Row 204: the facade each acquisition member belongs to (its image reader runs in the acquisition's turn).
	const facadeOf = new WeakMap<ImageFunction, JournalFacade>();
	// Row 252: each store's revision reader, by its pure-read members and its hold acquisition.
	const revisionOf = new WeakMap<object, RevisionReader>();
	const controlWriters = new WeakMap<ImageFunction, JournalWriterQueue>();
	// TS_DRP_DURABLE_DEBUG_WAITS=1: report long waits and every acquisition that meets an open hold (both stacks);
	// =2 (inventory): also refuse such an acquisition at once, as the base's owner slot did.
	const debugWaits = process.env.TS_DRP_DURABLE_DEBUG_WAITS === "1" || process.env.TS_DRP_DURABLE_DEBUG_WAITS === "2";
	if (debugWaits)
		JournalWriterQueue.onOverlap = (id, holder): "refuse" | "queue" => {
			port.postMessage({ t: "stuck", s: session, holder, waiting: [id], overlap: true } satisfies WorkerMessage);
			return process.env.TS_DRP_DURABLE_DEBUG_WAITS === "2" ? "refuse" : "queue";
		};
	if (debugWaits)
		JournalWriterQueue.onGranted = (id, waitedMs): void =>
			port.postMessage({
				t: "stuck",
				s: session,
				holder: undefined,
				waiting: [id],
				overlap: true,
				grantedMs: waitedMs,
			} satisfies WorkerMessage);
	if (debugWaits)
		setInterval(() => {
			for (const writers of queues) {
				const waiting = writers.stuck(3000);
				if (waiting.length > 0)
					port.postMessage({ t: "stuck", s: session, holder: writers.holder, waiting } satisfies WorkerMessage);
			}
		}, 1000).unref();
	const rowViews = new WeakSet<object>();
	const methodNames = new Map<ImageFunction, string>();
	const opNames = new Map<number, string>();

	// Test controls only (observeDurableWorkerSql): every SQL call on this thread's connections is reported to the
	// JS thread, tagged with the durable call it ran under (an AsyncLocalStorage context entered only with test
	// controls), so the JS side can count it and attribute it to that call's JS stack exactly as a node:sqlite seam
	// on the JS thread did before the store moved here. Off until the host asks; production never enables it.
	const callContext = testControls ? new AsyncLocalStorage<number>() : undefined;
	let observingSql = false;
	let sqlFault: DurableSqlFaultRule | null = null;
	const installSqlObserver = (): void => {
		const connections = new WeakMap<object, Readonly<{ id: number; location: string | null }>>();
		const statements = new WeakMap<object, object>();
		let nextConnection = 1;
		const connectionOf = (database: object | undefined): Readonly<{ id: number; location: string | null }> => {
			if (database === undefined) return { id: 0, location: null };
			let known = connections.get(database);
			if (known === undefined) {
				let location: string | null = null;
				try {
					location = (database as unknown as { location(): string | null }).location();
				} catch {
					/* a closed connection has no location */
				}
				known = { id: nextConnection++, location };
				connections.set(database, known);
			}
			return known;
		};
		const report = (database: object | undefined, method: DurableSqlMethod, sql: string, rows: number): void => {
			if (!observingSql) return;
			const connection = connectionOf(database);
			port.postMessage({
				t: "sql",
				s: session,
				e: { id: callContext?.getStore() ?? 0, c: connection.id, l: connection.location, m: method, q: sql, r: rows },
			} satisfies WorkerMessage);
		};
		const database = DatabaseSync.prototype as unknown as Record<string, (...args: unknown[]) => unknown>;
		const statement = StatementSync.prototype as unknown as Record<string, (...args: unknown[]) => unknown>;
		const prepare = database.prepare,
			exec = database.exec;
		database.prepare = function (this: object, ...args: unknown[]): unknown {
			const prepared = prepare.apply(this, args);
			if (typeof prepared === "object" && prepared !== null) statements.set(prepared, this);
			return prepared;
		};
		database.exec = function (this: object, ...args: unknown[]): unknown {
			const result = exec.apply(this, args);
			report(this, "exec", String(args[0] ?? ""), 0);
			return result;
		};
		const sqlOf = (self: object): string => String((self as { sourceSQL?: string }).sourceSQL ?? "");
		for (const method of ["run", "get", "all"] as const) {
			const original = statement[method];
			statement[method] = function (this: object, ...args: unknown[]): unknown {
				const rule = sqlFault;
				if (
					rule !== null &&
					rule.method === method &&
					rule.includes.every((part) => sqlOf(this).includes(part)) &&
					(rule.arg === undefined || args[rule.arg[0]] === rule.arg[1])
				) {
					port.postMessage({ t: "sqlFaulted", s: session } satisfies WorkerMessage);
					throw new Error(rule.message);
				}
				const result = original.apply(this, args);
				const rows =
					method === "all"
						? Array.isArray(result)
							? result.length
							: 0
						: method === "get"
							? result === undefined
								? 0
								: 1
							: 0;
				report(statements.get(this), method, sqlOf(this), rows);
				return result;
			};
		}
		const iterate = statement.iterate;
		statement.iterate = function (this: object, ...args: unknown[]): IterableIterator<unknown> {
			const iterator = iterate.apply(this, args) as IterableIterator<unknown>;
			const owner = statements.get(this),
				sql = sqlOf(this);
			report(owner, "iterate", sql, 0);
			const next = iterator.next.bind(iterator);
			iterator.next = (...values: [] | [unknown]): IteratorResult<unknown> => {
				const step = next(...values);
				if (step.done !== true) report(owner, "row", sql, 1);
				return step;
			};
			return iterator;
		};
	};

	// Test controls: present only when the host enabled them before spawning this worker.
	let armed: { method: string; point: DurableFaultPoint; ms: number } | undefined;
	let midArmed = false,
		slowMs = 0,
		inTransaction = false;
	if (testControls) {
		const exec = DatabaseSync.prototype.exec,
			run = StatementSync.prototype.run;
		// A commit watch (watchDurableWorkerCommits): after each COMMIT returns, publish it and wait until the
		// JS thread's watch ran (it may kill the process at exactly this commit).
		const shared = data?.commitShared instanceof SharedArrayBuffer ? data.commitShared : undefined;
		const opened = new WeakMap<DatabaseSync, string>();
		let commits = 0;
		const paused = (database: DatabaseSync, sql: string): void => {
			if (shared === undefined) return;
			const state = new Int32Array(shared, 0, 4);
			const location = (database as unknown as { location(): string | null }).location();
			const bytes = new TextEncoder().encode(JSON.stringify({ location, sql, begin: opened.get(database) }));
			new Uint8Array(shared, 16, bytes.length).set(bytes);
			Atomics.store(state, 2, bytes.length);
			const sequence = ++commits;
			Atomics.store(state, 0, sequence);
			port.postMessage({ t: "commit", s: session } satisfies WorkerMessage);
			while (Atomics.load(state, 1) !== sequence) Atomics.wait(state, 1, Atomics.load(state, 1));
		};
		DatabaseSync.prototype.exec = function (this: DatabaseSync, sql: string): void {
			const statement = typeof sql === "string" ? sql.trimStart().toUpperCase() : "";
			if (statement.startsWith("COMMIT") && slowMs > 0) {
				const until = performance.now() + slowMs;
				while (performance.now() < until) {
					/* the slow disk this control stands in for */
				}
			}
			const result = exec.call(this, sql);
			if (statement.startsWith("BEGIN")) {
				inTransaction = true;
				opened.set(this, sql);
			} else if (statement.startsWith("COMMIT") || statement.startsWith("ROLLBACK") || statement.startsWith("END"))
				inTransaction = false;
			if (statement.startsWith("COMMIT") || statement.endsWith("COMMIT")) paused(this, sql);
			return result;
		};
		// A run gate (gateDurableWorkerRuns, row 277): while the JS thread has a gate set, publish each statement run
		// before it starts and wait until the JS thread's gate decided it; a refusal throws its message here, where a
		// native failure of the statement would throw.
		const gateShared = data?.runGateShared instanceof SharedArrayBuffer ? data.runGateShared : undefined;
		const prepare = DatabaseSync.prototype.prepare;
		const preparedOn = new WeakMap<object, DatabaseSync>();
		DatabaseSync.prototype.prepare = function (this: DatabaseSync, sql: string) {
			const statement = prepare.call(this, sql);
			preparedOn.set(statement, this);
			return statement;
		} as DatabaseSync["prepare"];
		let runs = 0;
		const gated = (statement: StatementSync): void => {
			if (gateShared === undefined) return;
			const state = new Int32Array(gateShared, 0, 8);
			if (Atomics.load(state, 5) !== 1) return;
			let location: string | null = null;
			try {
				location =
					(preparedOn.get(statement) as unknown as { location(): string | null } | undefined)?.location() ?? null;
			} catch {
				/* a closed connection has no location */
			}
			const sql = String((statement as unknown as { sourceSQL?: string }).sourceSQL ?? "").slice(0, 8_192);
			const bytes = new TextEncoder().encode(JSON.stringify({ location, sql }));
			new Uint8Array(gateShared, 32, bytes.length).set(bytes);
			Atomics.store(state, 2, bytes.length);
			const sequence = ++runs;
			Atomics.store(state, 0, sequence);
			port.postMessage({ t: "run", s: session } satisfies WorkerMessage);
			while (Atomics.load(state, 1) !== sequence) Atomics.wait(state, 1, Atomics.load(state, 1));
			if (Atomics.load(state, 3) === 1)
				throw new Error(new TextDecoder().decode(new Uint8Array(gateShared, 32, Atomics.load(state, 4)).slice()));
		};
		StatementSync.prototype.run = function (this: StatementSync, ...args: unknown[]) {
			gated(this);
			if (midArmed && inTransaction) process.exit(71);
			return (run as (...a: unknown[]) => ReturnType<StatementSync["run"]>).apply(this, args);
		} as StatementSync["run"];
		installSqlObserver();
	}

	/**
	 * Posts one reply. The image is encoded first (registering every handle it carries), then `late`
	 * names the handles the JS side adapts.
	 * @param id
	 * @param ok
	 * @param value
	 * @param probe
	 * @param late
	 */
	const reply = (
		id: number,
		ok: boolean,
		value: unknown,
		probe?: unknown,
		late?: () => Extras,
		snapshot?: HoldSnapshot
	): void => {
		let image: Image;
		try {
			image = encodeImage(
				{
					v: value,
					...(probe === undefined ? {} : { p: probe }),
					...(snapshot === undefined
						? {}
						: {
								s: {
									o: snapshot.objectId,
									v: snapshot.value,
									p: snapshot.probe,
									...(snapshot.rev === undefined ? {} : { r: snapshot.rev }),
								},
							}),
				},
				{ fn: register }
			);
		} catch (error) {
			ok = false;
			late = undefined;
			image = encodeImage(
				{ v: error instanceof Error ? error : new TypeError("DURABLE_IMAGE_UNENCODABLE") },
				{ fn: register }
			);
		}
		let extras: Extras = {};
		try {
			extras = late?.() ?? {};
		} catch {
			/* An adapter capture failure leaves that member unavailable, never the result. */
		}
		const op = opStats ? opNames.get(id) : undefined;
		if (op !== undefined) opNames.delete(id);
		const start = traceTimes ? dispatched.get(id) : undefined;
		if (start !== undefined) dispatched.delete(id);
		port.postMessage({
			t: "reply",
			s: session,
			id,
			ok,
			image,
			...extras,
			...(op === undefined ? {} : { op }),
			...(start === undefined ? {} : { tw: [start, now()] as const }),
		} satisfies WorkerMessage);
	};

	/**
	 * Invokes now; replies when settled. `after` captures adapter state from a fulfilled value.
	 * @param id
	 * @param operation
	 * @param after
	 * @param fault
	 */
	const settle = (
		id: number,
		operation: () => unknown,
		after: (value: unknown) => Readonly<{ probe?: unknown; late?(): Extras; snapshot?: HoldSnapshot }>,
		fault: DurableFaultPoint | undefined,
		revision?: RevisionReader
	): void => {
		// Row 252: a pure read bracketed by its store's revision (read now, before it runs, and again when it settled).
		let before: readonly [number, number, number] | undefined;
		try {
			before = revision?.();
		} catch {
			before = undefined;
		}
		const finish = (ok: boolean, value: unknown): void => {
			midArmed = false;
			slowMs = 0;
			if (fault === "afterCommit") process.exit(72);
			if (!ok) return reply(id, false, value);
			let rev: readonly [number, number, number] | undefined;
			if (before !== undefined)
				try {
					const settled = revision?.();
					if (sameRevision(before, settled)) rev = before;
				} catch {
					rev = undefined;
				}
			let captured: ReturnType<typeof after> = {};
			try {
				captured = after(value);
			} catch {
				/* as above */
			}
			const late = captured.late;
			reply(
				id,
				true,
				value,
				captured.probe,
				rev === undefined ? late : (): Extras => ({ ...(late?.() ?? {}), rev }),
				captured.snapshot
			);
		};
		let result: unknown;
		try {
			result = callContext === undefined ? operation() : callContext.run(id, operation);
		} catch (error) {
			return finish(false, error);
		}
		if (
			result !== null &&
			(typeof result === "object" || typeof result === "function") &&
			typeof (result as PromiseLike<unknown>).then === "function"
		)
			(result as PromiseLike<unknown>).then(
				(value) => finish(true, value),
				(error: unknown) => finish(false, error)
			);
		else finish(true, result);
	};

	const faultFor = (fn: ImageFunction): DurableFaultPoint | undefined => {
		if (armed === undefined || methodNames.get(fn) !== armed.method) return undefined;
		const fault = armed;
		armed = undefined;
		if (fault.point === "before") process.exit(70);
		if (fault.point === "mid") midArmed = true;
		if (fault.point === "slowCommit") slowMs = fault.ms;
		if (fault.point === "closeFails") {
			const close = DatabaseSync.prototype.close;
			DatabaseSync.prototype.close = function (this: DatabaseSync): void {
				DatabaseSync.prototype.close = close;
				// The connection stays open (leaked to the test worker's teardown); only the failure is reported.
				throw new Error("controlled native close failure");
			};
		}
		return fault.point;
	};

	const openJournal = (id: number, args: Image): void => {
		const writers = new JournalWriterQueue();
		let opened: RevisionReader | undefined;
		settle(
			id,
			() => {
				const [options] = decode(args) as [Parameters<typeof createNodeDurableLiveJournalStore>[0]];
				const hooks = {
					birthGate: <T>(write: () => T): Promise<T> => writers.birth(write),
					exposeRevision: (read: RevisionReader): void => {
						opened = read;
					},
				};
				return orderJournalWriters(createNodeDurableLiveJournalStoreWithHooks(options, undefined, hooks), writers);
			},
			(value) => {
				const facade = value as JournalFacade;
				if (debugWaits) queues.push(writers); // diagnostics only: kept for the process's life
				const turnMembers: ImageFunction[] = [];
				for (const [name, member] of Object.entries(facade)) {
					if (typeof member !== "function") continue;
					methodNames.set(member, name);
					memberQueues.set(member, writers);
					if (TURN_METHODS.has(name)) turnMembers.push(member);
					if (opened !== undefined && (PURE_READ_METHODS.has(name) || name === "acquireNativeReadReservation"))
						revisionOf.set(member, opened);
				}
				if (facade.readRetirementImage !== undefined) kinds.set(facade.readRetirementImage, "readImage");
				if (facade.acquireRetirementControl !== undefined) kinds.set(facade.acquireRetirementControl, "acquireControl");
				kinds.set(facade.acquireNativeReadReservation, "acquireHold");
				facadeOf.set(facade.acquireNativeReadReservation, facade);
				return {
					late: (): Extras => {
						const turns = turnMembers
							.map((member) => byFn.get(member))
							.filter((handle): handle is number => handle !== undefined);
						const capture = facade.readRetirementImage?.captureCurrentProbe;
						const probeCapture = capture === undefined ? undefined : byFn.get(capture);
						const close = byFn.get(facade.close);
						const pure = Object.entries(facade)
							.filter(([name, member]) => typeof member === "function" && PURE_READ_METHODS.has(name))
							.map(([, member]) => byFn.get(member as ImageFunction))
							.filter((handle): handle is number => handle !== undefined);
						const image = facade.readRetirementImage === undefined ? undefined : byFn.get(facade.readRetirementImage);
						return {
							adapt: {
								turns,
								pure,
								...(image === undefined ? {} : { image }),
								...(probeCapture === undefined ? {} : { probeCapture }),
								...(close === undefined ? {} : { close }),
							},
						};
					},
				};
			},
			undefined
		);
	};

	const call = (id: number, entry: Entry, self: boolean, args: Image): void => {
		if (traceTimes) dispatched.set(id, now());
		if (opStats) opNames.set(id, methodNames.get(entry.fn) ?? entry.fn.name ?? "?");
		const receiver = self ? entry.home : undefined;
		const fault = faultFor(entry.fn);
		const kind = kinds.get(entry.fn);
		const view = receiver !== undefined && rowViews.has(receiver) ? (receiver as RowsView) : undefined;
		JournalWriterQueue.dispatching = id;
		let decoded: unknown[] | undefined;
		const invoke = (): unknown => Reflect.apply(entry.fn, receiver, (decoded = decode(args) as unknown[]));
		const writers = controlWriters.get(entry.fn);
		// Row 204 (formal/durable-hold-snapshot.qnt): a proven hold freezes the journal file (the writer lock excludes
		// foreign connections; this FIFO parks our own writers until the ROLLBACK), so the retirement image read now,
		// in the acquisition's own turn after its BEGIN IMMEDIATE and first check, is the image every read inside the
		// hold answers. It is shipped with the acquisition reply only when the hold is granted (route A).
		const imageFacade = kind === "acquireHold" ? facadeOf.get(entry.fn) : undefined;
		let snapshot: HoldSnapshot | undefined;
		const acquireWithImage =
			imageFacade?.readRetirementImage === undefined
				? undefined
				: (): unknown =>
						Promise.resolve(invoke()).then(async (lease: unknown) => {
							const objectId = (decoded?.[0] as { objectId?: unknown } | undefined)?.objectId;
							const reader = imageFacade.readRetirementImage;
							if (reader === undefined) return lease;
							if (typeof lease !== "object" || lease === null || typeof objectId !== "string") return lease;
							if (provenHoldWatch(lease)?.provenFree() !== true) return lease;
							try {
								const read = await reader({ objectId });
								if (read.ok === true) {
									let probe: unknown;
									try {
										probe = reader.captureCurrentProbe?.call(reader, read.value as never);
									} catch {
										probe = undefined;
									}
									// Row 252: the store's revision under the lock (the file is frozen from the BEGIN IMMEDIATE on).
									let rev: readonly [number, number, number] | undefined;
									try {
										rev = revisionOf.get(entry.fn)?.();
									} catch {
										rev = undefined;
									}
									snapshot = { objectId, value: read, probe, ...(rev === undefined ? {} : { rev }) };
								}
							} catch {
								/* No snapshot: the JS side posts its own read. */
							}
							return lease;
						});
		settle(
			id,
			writers !== undefined ? (): Promise<unknown> => writers.write(invoke) : (acquireWithImage ?? invoke),
			(value) => {
				let alive: boolean | undefined;
				if (view !== undefined)
					try {
						view.readExactCanonicalRows.call(view);
						alive = true;
					} catch {
						alive = false;
					}
				const result = value as { ok?: unknown; value?: unknown } | null | undefined;
				const delivered =
					result?.ok === true && typeof result.value === "object" && result.value !== null ? result.value : undefined;
				if (delivered !== undefined && kind === "readImage") {
					const reader = entry.fn as NonNullable<JournalFacade["readRetirementImage"]>;
					let probe: unknown;
					try {
						probe = reader.captureCurrentProbe?.call(reader, delivered as never);
					} catch {
						probe = undefined;
					}
					return { probe, late: (): Extras => (alive === undefined ? {} : { alive }) };
				}
				if (kind === "acquireHold" && typeof value === "object" && value !== null) {
					// Route A: the hold's first check ran inside acquire. Granted only while proven now; the listener is
					// registered in this same turn as the reply is posted, so no event falls between them.
					const watch = provenHoldWatch(value);
					const lease = value as Readonly<{ check: ImageFunction; release: ImageFunction }>;
					if (watch?.provenFree() === true) {
						const hold = nextHold++;
						watch.onEnd(() => port.postMessage({ t: "unhold", s: session, hold } satisfies WorkerMessage));
						return {
							...(snapshot === undefined ? {} : { snapshot }),
							late: (): Extras => {
								const check = byFn.get(lease.check),
									release = byFn.get(lease.release);
								return check === undefined || release === undefined ? {} : { hold: { id: hold, check, release } };
							},
						};
					}
					return {};
				}
				if (delivered !== undefined && kind === "acquireControl") {
					const read = delivered as RowsView;
					rowViews.add(read);
					const owner = memberQueues.get(entry.fn);
					if (owner !== undefined)
						for (const member of Object.values(read))
							if (isImageFunction(member) && member !== read.readExactCanonicalRows) controlWriters.set(member, owner);
					// Row 260: its release may arrive as a "release" message.
					const release = (read as unknown as { release?: unknown }).release;
					if (isImageFunction(release)) controlReleases.add(release);
					let rows: readonly Uint8Array[] | null;
					try {
						rows = read.readExactCanonicalRows.call(read);
					} catch {
						rows = null;
					}
					return {
						late: (): Extras => {
							const fn = byFn.get(read.readExactCanonicalRows);
							return fn === undefined ? {} : { rows: { fn, rows } };
						},
					};
				}
				return { late: (): Extras => (alive === undefined ? {} : { alive }) };
			},
			fault,
			// Row 252: only a pure read on its own facade is bracketed (an acquisition reads its revision under the lock).
			PURE_READ_METHODS.has(methodNames.get(entry.fn) ?? "") ? revisionOf.get(entry.fn) : undefined
		);
	};

	port.on("message", (message: HostMessage) => {
		if (message.s !== session) return; // G4: never another session's message.
		if (message.t === "hello") {
			if (message.v !== DURABLE_HOST_PROTOCOL) {
				port.postMessage({
					t: "refused",
					s: session,
					v: DURABLE_HOST_PROTOCOL,
					reason: "protocol",
				} satisfies WorkerMessage);
				process.exit(73);
			}
			greeted = true;
			port.postMessage({
				t: "hello",
				s: session,
				v: DURABLE_HOST_PROTOCOL,
				url: import.meta.url,
				testControls,
			} satisfies WorkerMessage);
			return;
		}
		if (!greeted) return;
		switch (message.t) {
			case "drop":
				return drop(message.drops);
			case "release": {
				// Row 260: the JS side already answered this control read's release; run it here, ahead of every later
				// message. The store's release marks the view released and joins its settled CAS; it never rejects.
				drop(message.drops);
				const entry = handles.get(message.h);
				if (entry !== undefined && controlReleases.has(entry.fn))
					try {
						void Promise.resolve(Reflect.apply(entry.fn, message.self ? entry.home : undefined, [])).catch(
							() => undefined
						);
					} catch {
						/* The store's release does not throw. */
					}
				return;
			}
			case "observe":
				// Test controls only; a worker without them ignores it (the host refuses to observe it).
				if (testControls) observingSql = message.on;
				return;
			case "sqlFault":
				if (testControls) sqlFault = message.rule;
				return;
			case "arm":
				if (!testControls) return reply(message.id, false, new TypeError("DURABLE_HOST_TEST_CONTROLS_DISABLED"));
				armed = { method: message.method, point: message.point, ms: message.ms ?? 0 };
				return reply(message.id, true, null);
			case "open":
				drop(message.drops);
				if (message.family !== "journal") return reply(message.id, false, new TypeError("DURABLE_HOST_UNKNOWN_FAMILY"));
				return openJournal(message.id, message.args);
			case "call": {
				drop(message.drops);
				const entry = handles.get(message.h);
				if (entry === undefined) return reply(message.id, false, new TypeError("DURABLE_HOST_UNKNOWN_HANDLE"));
				return call(message.id, entry, message.self, message.args);
			}
		}
	});
}

start();
