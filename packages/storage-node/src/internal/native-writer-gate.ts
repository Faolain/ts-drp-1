import { resolve } from "node:path";

/**
 * In-process custody of a SQLite file's writer reservation.
 *
 * node:sqlite is synchronous: a connection that meets a held writer reservation
 * runs SQLite's busy handler, which sleeps the only JS thread. When the holder is
 * another connection in this same thread (an issue job's private signing
 * connection, a native sign admission, a native read reservation: each holds
 * BEGIN IMMEDIATE across awaits) it can never release while the waiter sleeps, so
 * the wait always ends in SQLITE_BUSY after busy_timeout, having frozen the event
 * loop for that long. In-process holders register here so a writer can wait for
 * them asynchronously instead. Holders in other processes still meet busy_timeout,
 * which works for them because they progress independently.
 */
interface Gate {
	holders: number;
	free?: Readonly<{ promise: Promise<void>; resolve(): void }>;
}

const gates = new Map<string, Gate>();

/**
 * Registers an in-process holder of a file's writer reservation.
 * @param filename - The SQLite file (any spelling that resolves to the same path).
 * @returns Idempotent release; call it once the holder's transaction ended.
 */
export function holdNativeWriter(filename: string): () => void {
	const key = resolve(filename);
	let gate = gates.get(key);
	if (gate === undefined) {
		gate = { holders: 0 };
		gates.set(key, gate);
	}
	const held = gate;
	held.holders++;
	let released = false;
	return (): void => {
		if (released) return;
		released = true;
		held.holders--;
		if (held.holders > 0) return;
		if (gates.get(key) === held) gates.delete(key);
		held.free?.resolve();
	};
}

/**
 * Whether an in-process connection holds the file's writer reservation now.
 * @param filename - The SQLite file.
 * @returns True while any registered holder has not released.
 */
export function nativeWriterHeld(filename: string): boolean {
	return gates.has(resolve(filename));
}

/**
 * The waits a writer makes, without blocking the event loop, before it may begin on the file, or on all of several
 * files that its one synchronous write takes (a room database's owner lock file, then the room file):
 *
 *     for (const wait of nativeWriterWaits(filenames, boundMs)) await wait;
 *     // no in-process holder here: begin (and register) before any further await
 *
 * One release wakes every waiter, and a caller resumes some microtasks after its wait settled, so another waiter
 * or a newcomer may hold again by then. The loop therefore looks at the holders again in the caller's own
 * synchronous frame and ends only when it finds none (formal/native-writer-gate-wakeup.qnt). Uncontended it yields
 * nothing and the caller never leaves its frame. With several files each look covers all of them, because one can be
 * taken again during the wait for another. Nothing is reserved for a waiter, so one that gives up, throws or
 * never begins delays no other. `boundMs` limits all the waits together, from the first.
 * @param filenames - The SQLite file, or every file the write takes.
 * @param boundMs - The longest total wait (the writer's busy budget).
 * @param expired - The refusal thrown into the loop when the bound expired with a holder still present.
 * @yields A wait that never rejects; await it before the next one.
 */
export function* nativeWriterWaits(
	filenames: string | readonly string[],
	boundMs: number,
	expired: () => Error = nativeWriterBusyError
): Generator<Promise<void>, void, undefined> {
	const keys = (typeof filenames === "string" ? [filenames] : filenames).map((filename) => resolve(filename));
	const heldGate = (): Gate | undefined => {
		for (const key of keys) {
			const gate = gates.get(key);
			if (gate !== undefined) return gate;
		}
		return undefined;
	};
	const deadline = performance.now() + boundMs;
	for (let gate = heldGate(); gate !== undefined; gate = heldGate()) {
		const remaining = deadline - performance.now();
		if (remaining <= 0) throw expired();
		yield released(gate, remaining);
	}
}

/**
 * One wait for a gate's last holder.
 * @param gate - The held gate.
 * @param boundMs - The longest wait.
 */
async function released(gate: Gate, boundMs: number): Promise<void> {
	let resolveFree!: () => void;
	const free = (gate.free ??= Object.freeze({
		promise: new Promise<void>((settle) => {
			resolveFree = settle;
		}),
		resolve: () => resolveFree(),
	}));
	let timer: ReturnType<typeof setTimeout> | undefined;
	await Promise.race([
		free.promise,
		new Promise<void>((settle) => {
			timer = setTimeout(settle, boundMs);
		}),
	]);
	clearTimeout(timer);
}

/**
 * The refusal a private writer gives when its bounded wait expires: the same
 * shape node:sqlite throws for SQLITE_BUSY, without having slept the thread.
 * @returns A busy error equivalent to the BEGIN IMMEDIATE it replaces.
 */
export function nativeWriterBusyError(): Error {
	return Object.assign(new Error("database is locked"), {
		code: "ERR_SQLITE_ERROR",
		errcode: 5,
		errstr: "database is locked",
	});
}
