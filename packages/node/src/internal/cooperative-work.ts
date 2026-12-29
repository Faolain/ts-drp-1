// Host-level scheduling for cooperative native work in one event loop, which
// several rooms (or a creator and a co-located peer) may share.
//
// Foreground work (an admitted issuance job, ordinary readiness, a room's issue
// drain) registers while it runs. Background walks (recovery-pool maintenance)
// run in the background lane. A background host turn defers while foreground
// work is registered, so each foreground yield admits timers and transport
// callbacks instead of one more background span.
//
// There is no async context here, so the lane is ambient and scoped to drains
// we own: a background walk enters through a background host turn of its own,
// and each resumed background turn restores the lane for its microtask drain
// only (cleared by the next process tick, which runs when that drain ends; a
// host without one does not restore it, so there only the entry turn defers).
// A checkpoint created in the lane keeps it. Everything else is unclassified
// and never deferred. A misclassified turn only waits, and every deferral is
// bounded: it resumes once the foreground cohort it found has released, after
// an idle window in which the host keeps turning without foreground progress,
// or at the hard bound. The scheduler holds and detaches no custody: callers
// keep their ownership and recheck currency and stopping after every host
// turn, deferral included.

/** A deferred background turn resumes after this many idle polls without foreground progress. */
export const BACKGROUND_IDLE_POLLS = 5;
/** Interval of one idle poll; a host that is not turning does not advance the count. */
export const BACKGROUND_IDLE_POLL_MS = 10;
/** Hard bound on one background deferral, whatever the foreground does. */
export const BACKGROUND_DEFERRAL_BOUND_MS = 1_000;

type Lane = "background" | undefined;
type WakeReason = "released" | "idle" | "bound";
type ResumeObserver = (reason: WakeReason | undefined) => void;
type Waiter = { readonly cohort: Set<object>; wake(reason: WakeReason): void };

let hostTaskChannel: Readonly<{ queue: (() => void)[]; post(): void }> | undefined;
/**
 * Runs `callback` in the next host task, never inside the current one, and without a timer clamp:
 * Node's setImmediate (the timers and poll phases run before it, so every ready timer and
 * transport callback gets its task first), else a MessageChannel task (queued behind every task
 * already queued), else setTimeout. A nested setTimeout(0) waits at least 1 ms on Node and 4 ms in
 * a browser, which left the thread idle at every turn of a background walk with nothing else ready
 * (decision row 285).
 * The host's functions are read at each call, as setTimeout was, so installed test clocks still apply.
 * @param callback - The continuation.
 */
export function scheduleHostTask(callback: () => void): void {
	const immediate: unknown = Reflect.get(globalThis, "setImmediate");
	if (typeof immediate === "function") {
		Reflect.apply(immediate, globalThis, [callback]);
		return;
	}
	const Channel: unknown = Reflect.get(globalThis, "MessageChannel");
	if (typeof Channel === "function") {
		if (hostTaskChannel === undefined) {
			const channel = new (Channel as typeof MessageChannel)();
			const queue: (() => void)[] = [];
			channel.port1.onmessage = (): void => queue.shift()?.();
			hostTaskChannel = Object.freeze({ queue, post: (): void => channel.port2.postMessage(undefined) });
		}
		hostTaskChannel.queue.push(callback);
		hostTaskChannel.post();
		return;
	}
	setTimeout(callback, 0);
}
const foreground = new Set<object>();
const waiters = new Set<Waiter>();
let running: Lane;
// Advanced by every resumed turn outside the background lane. Registered
// foreground runs through such turns, so an idle window observes none.
let progress = 0;
/**
 * One slice of a background walk: once the current host task has run this long since the walk's
 * slice began in it, the walk's next checkpoint (`backgroundCheckpoint`) starts a new task. A
 * quarter of the task bound below, so a slice plus one indivisible step (a native transaction or a
 * stage between two checkpoints, measured at up to 6.5 ms) plus a garbage-collection pause landing
 * in it (measured at 5 to 9 ms on Node) stays inside it. At half the bound (8 ms) a pause in a full
 * slice's last step outlasted it.
 */
export const BACKGROUND_SLICE_MS = 4;
/**
 * The longest host task a background walk may hold: half a 30 Hz movement tick (Profile M's
 * ephemeral rate is 20 to 30 Hz), so a tick is never late by more than half its period.
 * Measured (`readBackgroundLaneCounts`), never enforced by scheduling.
 */
export const BACKGROUND_TASK_BOUND_MS = 16;
// Background walks entered and not yet settled.
let activeWalks = 0;
// When the walk's slice began in the current drain (cleared when the drain ends); read by
// `backgroundCheckpoint`.
let sliceStarted: number | undefined;
// Measurement only (never read by scheduling): background host turns, how each deferred one
// resumed, and the background slices (how many, how many outlasted the task bound, the longest,
// and the slice turns that ended one).
const laneCounts = {
	backgroundTurns: 0,
	deferred: 0,
	released: 0,
	idle: 0,
	bound: 0,
	slices: 0,
	slicesOverBound: 0,
	longestSliceMs: 0,
	sliceTurns: 0,
};

/** Background-lane host turn counts since load; for tests and diagnostics only. */
export type BackgroundLaneCounts = Readonly<typeof laneCounts>;
/**
 * Reads the background-lane counters. Scheduling never reads them.
 * @returns A frozen copy: resumed background turns, how many deferred, how each deferral ended,
 * and the background slices (count, how many ran longer than `BACKGROUND_TASK_BOUND_MS`, the
 * longest, and how many ended in a slice turn).
 */
export function readBackgroundLaneCounts(): BackgroundLaneCounts {
	return Object.freeze({ ...laneCounts });
}

// Clears a restored lane once the resumed drain ends. Without a process tick
// there is no such boundary, so the lane is not restored at all there.
const endOfDrain: ((callback: () => void) => void) | undefined = ((): ((callback: () => void) => void) | undefined => {
	const tick = (globalThis as { process?: { nextTick?: unknown } }).process?.nextTick;
	return typeof tick === "function"
		? (callback: () => void): void => Reflect.apply(tick, undefined, [callback])
		: undefined;
})();
// Begins the walk's slice in the current drain, once; it ends with the drain.
function markSlice(): void {
	if (sliceStarted !== undefined || endOfDrain === undefined) return;
	const started = performance.now();
	sliceStarted = started;
	endOfDrain(() => {
		if (sliceStarted === started) sliceStarted = undefined;
		const ms = performance.now() - started;
		laneCounts.slices++;
		if (ms > BACKGROUND_TASK_BOUND_MS) laneCounts.slicesOverBound++;
		if (ms > laneCounts.longestSliceMs) laneCounts.longestSliceMs = ms;
	});
}
function restore(lane: Lane): void {
	if (lane === undefined || endOfDrain === undefined) {
		running = undefined;
		return;
	}
	running = lane;
	markSlice();
	endOfDrain(() => {
		running = undefined;
	});
}

function deferBehindForeground(): Promise<WakeReason> | undefined {
	if (foreground.size === 0) return undefined;
	return new Promise<WakeReason>((resolve) => {
		const started = performance.now();
		let seen = progress;
		let idle = 0;
		let timer: ReturnType<typeof setTimeout> | undefined;
		laneCounts.deferred++;
		const waiter: Waiter = {
			cohort: new Set(foreground),
			wake: (reason: WakeReason): void => {
				if (!waiters.delete(waiter)) return;
				laneCounts[reason]++;
				clearTimeout(timer);
				// Resume in a host task of its own, never inside the releasing turn.
				scheduleHostTask(() => resolve(reason));
			},
		};
		const poll = (): void => {
			idle = progress === seen ? idle + 1 : 0;
			seen = progress;
			if (idle >= BACKGROUND_IDLE_POLLS || performance.now() - started >= BACKGROUND_DEFERRAL_BOUND_MS) {
				waiter.wake(idle >= BACKGROUND_IDLE_POLLS ? "idle" : "bound");
				return;
			}
			timer = setTimeout(poll, BACKGROUND_IDLE_POLL_MS);
		};
		waiters.add(waiter);
		timer = setTimeout(poll, BACKGROUND_IDLE_POLL_MS);
	});
}

function hostTurn(lane: Lane, onResume?: ResumeObserver): Promise<void> {
	running = undefined;
	return new Promise<void>((resolve) => scheduleHostTask(resolve)).then(() => {
		if (lane !== "background") {
			progress++;
			running = undefined;
			onResume?.(undefined);
			return undefined;
		}
		laneCounts.backgroundTurns++;
		const deferred = deferBehindForeground();
		if (deferred === undefined) {
			restore(lane);
			onResume?.(undefined);
			return undefined;
		}
		return deferred.then((reason) => {
			restore(lane);
			onResume?.(reason);
		});
	});
}

/**
 * Registers running foreground work until the returned release runs. Register
 * only admitted work that runs, never work waiting for a background result
 * (such a wait still ends, but only at the idle window or the bound).
 * @returns Idempotent release of this registration.
 */
export function beginForegroundWork(): () => void {
	const ticket = {};
	foreground.add(ticket);
	running = undefined;
	let released = false;
	return (): void => {
		if (released) return;
		released = true;
		foreground.delete(ticket);
		for (const waiter of [...waiters]) {
			waiter.cohort.delete(ticket);
			if (waiter.cohort.size === 0) waiter.wake("released");
		}
	};
}

/**
 * Runs a background walk. It starts in a background host turn of its own (so it
 * defers while foreground work is registered, and its first drain holds only
 * this walk), and the lane holds in every drain the walk resumes in until it
 * settles. Like any host turn, the caller's walk must recheck currency first.
 * @param work - The background walk.
 * @returns What `work` resolves to.
 */
export function runInBackgroundLane<T>(work: () => Promise<T>): Promise<T> {
	activeWalks++;
	return hostTurn("background")
		.then(work)
		.finally(() => {
			activeWalks--;
			running = undefined;
		});
}

/**
 * Give timers and transport callbacks a host task. Awaiting an already resolved
 * native promise only advances the microtask queue and does not do this.
 * Callers keep their existing ownership and must recheck currency after yielding.
 * Pass `"foreground"` when foreground work must never inherit an ambient
 * background lane restored for the current microtask drain.
 * @param lane - Optional explicit lane override (`"foreground"` never defers).
 * @returns Completion of the scheduling boundary.
 */
export function yieldToHost(lane?: "foreground"): Promise<void> {
	return hostTurn(lane === "foreground" ? undefined : running);
}

/**
 * A slice boundary of a background walk, for a caller between two complete steps (never inside a
 * native transaction). While a walk is active, in a drain the lane was restored for, or in any
 * drain while no foreground work is registered (a walk's continuation can resume in a drain the
 * lane was not restored for: a store queue another caller settled), the first call begins the
 * slice and a call once it has run `BACKGROUND_SLICE_MS` starts the next step in a new host task.
 * That turn only gives timers and transport a task: it does not defer behind foreground, so a
 * caller that is not a walk at worst starts its step one task later. Registered foreground work
 * never waits here. Callers keep their ownership and recheck currency after a turn, as after any.
 * @returns The host turn to await before the next step, or undefined to continue in this task.
 */
export function backgroundCheckpoint(): Promise<void> | undefined {
	if (activeWalks === 0 || endOfDrain === undefined || (running !== "background" && foreground.size !== 0))
		return undefined;
	if (sliceStarted === undefined) {
		markSlice();
		return undefined;
	}
	if (performance.now() - sliceStarted < BACKGROUND_SLICE_MS) return undefined;
	laneCounts.sliceTurns++;
	const lane = running;
	return new Promise<void>((resolve) => scheduleHostTask(resolve)).then(() => {
		restore(lane);
		markSlice();
	});
}

/**
 * A scheduling budget for one sequential read/preparation walk, not an authority
 * or a bound on an individual native operation. No work or custody is detached.
 * @param onResume - Optional diagnostic for each resumed turn of this checkpoint. Receives
 * the turn's wake reason, or undefined if that turn did not defer.
 * @returns A checkpoint that yields once its local scheduling budget expires.
 */
export function createWorkCheckpoint(onResume?: ResumeObserver): () => Promise<void> | undefined {
	const created = running;
	let deadline = performance.now() + 8;
	return (): Promise<void> | undefined => {
		if (performance.now() < deadline) return undefined;
		return hostTurn(created ?? running, onResume).then(() => {
			deadline = performance.now() + 8;
		});
	};
}
