/**
 * The durable worker (durability E, decision row 190): the one thread per process that owns every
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
import { DatabaseSync, StatementSync } from "node:sqlite";
import { isMainThread, parentPort, workerData } from "node:worker_threads";

import { createNodeDurableLiveJournalStore } from "../../live-journal.js";
import { decodeImage, encodeImage, type Image } from "./codec.js";
import { DURABLE_HOST_PROTOCOL, DURABLE_RESERVATION_WAIT_MS, type DurableFaultPoint, type HostMessage, type WorkerMessage } from "./protocol.js";

type Entry = { readonly fn: Function; readonly home: object | undefined; sent: number };
type JournalFacade = ReturnType<typeof createNodeDurableLiveJournalStore>;
type ReplyMessage = Extract<WorkerMessage, { t: "reply" }>;
type Extras = Partial<Pick<ReplyMessage, "adapt" | "rows" | "alive">>;
type RowsView = { readExactCanonicalRows(): readonly Uint8Array[] };

/** Facade members whose JS-side call first takes the background lane's host turn, as the store does. */
const TURN_METHODS = new Set(["readPage", "readClosedMembership", "readRetirementImage", "acquireRetirementControl", "acquireNativeReadReservation"]);

/**
 * The journal facade with its read reservation acquisitions queued in the worker: each waits (at most
 * DURABLE_RESERVATION_WAIT_MS) for the previous acquisition's hold to be released, then runs the store's
 * own acquisition unchanged (which still refuses a hold that is not released). Everything else is the
 * store's own frozen facade member.
 */
function serializeReservations(store: JournalFacade): JournalFacade {
	const acquire = store.acquireNativeReadReservation;
	let tail: Promise<void> = Promise.resolve();
	const acquireNativeReadReservation = async (input: Readonly<{ objectId: string }>) => {
		const previous = tail;
		let free!: () => void;
		tail = new Promise<void>((resolve) => (free = resolve));
		let timer: ReturnType<typeof setTimeout> | undefined;
		await Promise.race([previous, new Promise<void>((resolve) => (timer = setTimeout(resolve, DURABLE_RESERVATION_WAIT_MS)))]);
		clearTimeout(timer);
		let lease: Awaited<ReturnType<typeof acquire>>;
		try {
			lease = await acquire(input);
		} catch (error) {
			free();
			throw error;
		}
		return Object.freeze({
			check: () => lease.check(),
			release: (): Promise<void> => {
				free();
				return lease.release();
			},
		});
	};
	return Object.freeze({ ...store, acquireNativeReadReservation });
}

function start(): void {
	if (isMainThread || parentPort === null) throw new Error("DURABLE_WORKER_MAIN_THREAD");
	const port = parentPort;
	const data = workerData as Readonly<{ session?: unknown; testControls?: unknown }> | undefined;
	const session = typeof data?.session === "string" ? data.session : "";
	const testControls = data?.testControls === true;
	let greeted = false;

	// Handles of functions that crossed to the JS thread, each with the object it was found on (its
	// receiver when the JS side calls it on that object's mirror). `sent` counts crossings; the JS
	// side returns the count it received when its mirror is collected (G21: the table stays bounded
	// by what the JS thread still holds).
	let nextHandle = 1;
	const handles = new Map<number, Entry>();
	const byFn = new Map<Function, number>();
	const register = (fn: Function, home: object | undefined): number => {
		const known = byFn.get(fn);
		if (known !== undefined) {
			handles.get(known)!.sent++;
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
							fn: () => {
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
	const kinds = new Map<Function, "readImage" | "acquireControl">();
	const rowViews = new WeakSet<object>();
	const methodNames = new Map<Function, string>();

	// Test controls: present only when the host enabled them before spawning this worker.
	let armed: { method: string; point: DurableFaultPoint; ms: number } | undefined;
	let midArmed = false,
		slowMs = 0,
		inTransaction = false;
	if (testControls) {
		const exec = DatabaseSync.prototype.exec,
			run = StatementSync.prototype.run;
		DatabaseSync.prototype.exec = function (this: DatabaseSync, sql: string) {
			const statement = typeof sql === "string" ? sql.trimStart().toUpperCase() : "";
			if (statement.startsWith("COMMIT") && slowMs > 0) {
				const until = performance.now() + slowMs;
				while (performance.now() < until) {
					/* the slow disk this control stands in for */
				}
			}
			const result = exec.call(this, sql);
			if (statement.startsWith("BEGIN")) inTransaction = true;
			else if (statement.startsWith("COMMIT") || statement.startsWith("ROLLBACK") || statement.startsWith("END")) inTransaction = false;
			return result;
		};
		StatementSync.prototype.run = function (this: StatementSync, ...args: unknown[]) {
			if (midArmed && inTransaction) process.exit(71);
			return (run as (...a: unknown[]) => ReturnType<StatementSync["run"]>).apply(this, args);
		} as StatementSync["run"];
	}

	/**
	 * Posts one reply. The image is encoded first (registering every handle it carries), then `late`
	 * names the handles the JS side adapts.
	 */
	const reply = (id: number, ok: boolean, value: unknown, probe?: unknown, late?: () => Extras): void => {
		let image: Image;
		try {
			image = encodeImage(probe === undefined ? { v: value } : { v: value, p: probe }, { fn: register });
		} catch (error) {
			ok = false;
			late = undefined;
			image = encodeImage({ v: error instanceof Error ? error : new TypeError("DURABLE_IMAGE_UNENCODABLE") }, { fn: register });
		}
		let extras: Extras = {};
		try {
			extras = late?.() ?? {};
		} catch {
			/* An adapter capture failure leaves that member unavailable, never the result. */
		}
		port.postMessage({ t: "reply", s: session, id, ok, image, ...extras } satisfies WorkerMessage);
	};

	/** Invokes now; replies when settled. `after` captures adapter state from a fulfilled value. */
	const settle = (
		id: number,
		operation: () => unknown,
		after: (value: unknown) => Readonly<{ probe?: unknown; late?: () => Extras }>,
		fault: DurableFaultPoint | undefined
	): void => {
		const finish = (ok: boolean, value: unknown): void => {
			midArmed = false;
			slowMs = 0;
			if (fault === "afterCommit") process.exit(72);
			if (!ok) return reply(id, false, value);
			let captured: ReturnType<typeof after> = {};
			try {
				captured = after(value);
			} catch {
				/* as above */
			}
			reply(id, true, value, captured.probe, captured.late);
		};
		let result: unknown;
		try {
			result = operation();
		} catch (error) {
			return finish(false, error);
		}
		if (result !== null && (typeof result === "object" || typeof result === "function") && typeof (result as PromiseLike<unknown>).then === "function")
			(result as PromiseLike<unknown>).then(
				(value) => finish(true, value),
				(error: unknown) => finish(false, error)
			);
		else finish(true, result);
	};

	const faultFor = (fn: Function): DurableFaultPoint | undefined => {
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

	const openJournal = (id: number, args: Image): void =>
		settle(
			id,
			() => {
				const [options] = decode(args) as [Parameters<typeof createNodeDurableLiveJournalStore>[0]];
				return serializeReservations(createNodeDurableLiveJournalStore(options));
			},
			(value) => {
				const facade = value as JournalFacade;
				const turnMembers: Function[] = [];
				for (const [name, member] of Object.entries(facade)) {
					if (typeof member !== "function") continue;
					methodNames.set(member, name);
					if (TURN_METHODS.has(name)) turnMembers.push(member);
				}
				if (facade.readRetirementImage !== undefined) kinds.set(facade.readRetirementImage, "readImage");
				if (facade.acquireRetirementControl !== undefined) kinds.set(facade.acquireRetirementControl, "acquireControl");
				return {
					late: () => {
						const turns = turnMembers.map((member) => byFn.get(member)).filter((handle): handle is number => handle !== undefined);
						const capture = facade.readRetirementImage?.captureCurrentProbe;
						const probeCapture = capture === undefined ? undefined : byFn.get(capture);
						const close = byFn.get(facade.close);
						return { adapt: { turns, ...(probeCapture === undefined ? {} : { probeCapture }), ...(close === undefined ? {} : { close }) } };
					},
				};
			},
			undefined
		);

	const call = (id: number, entry: Entry, self: boolean, args: Image): void => {
		const receiver = self ? entry.home : undefined;
		const fault = faultFor(entry.fn);
		const kind = kinds.get(entry.fn);
		const view = receiver !== undefined && rowViews.has(receiver) ? (receiver as RowsView) : undefined;
		settle(
			id,
			() => entry.fn.apply(receiver, decode(args) as unknown[]),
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
				const delivered = result?.ok === true && typeof result.value === "object" && result.value !== null ? result.value : undefined;
				if (delivered !== undefined && kind === "readImage") {
					const reader = entry.fn as NonNullable<JournalFacade["readRetirementImage"]>;
					let probe: unknown;
					try {
						probe = reader.captureCurrentProbe?.call(reader, delivered as never);
					} catch {
						probe = undefined;
					}
					return { probe, late: () => (alive === undefined ? {} : { alive }) };
				}
				if (delivered !== undefined && kind === "acquireControl") {
					const read = delivered as RowsView;
					rowViews.add(read);
					let rows: readonly Uint8Array[] | null;
					try {
						rows = read.readExactCanonicalRows.call(read);
					} catch {
						rows = null;
					}
					return {
						late: () => {
							const fn = byFn.get(read.readExactCanonicalRows);
							return fn === undefined ? {} : { rows: { fn, rows } };
						},
					};
				}
				return { late: () => (alive === undefined ? {} : { alive }) };
			},
			fault
		);
	};

	port.on("message", (message: HostMessage) => {
		if (message.s !== session) return; // G4: never another session's message.
		if (message.t === "hello") {
			if (message.v !== DURABLE_HOST_PROTOCOL) {
				port.postMessage({ t: "refused", s: session, v: DURABLE_HOST_PROTOCOL, reason: "protocol" } satisfies WorkerMessage);
				process.exit(73);
			}
			greeted = true;
			port.postMessage({ t: "hello", s: session, v: DURABLE_HOST_PROTOCOL, url: import.meta.url, testControls } satisfies WorkerMessage);
			return;
		}
		if (!greeted) return;
		switch (message.t) {
			case "drop":
				return drop(message.drops);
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
