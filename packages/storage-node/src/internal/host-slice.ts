import { backgroundCheckpoint } from "@ts-drp/node/cooperative-work";

/**
 * Starts one native store operation of a background walk at a slice boundary.
 *
 * Node's SQLite answers in the caller's task, so an awaited native call resumes its walk in the
 * same microtask drain; the browser's IndexedDB answers in a later task. A background walk (the
 * recovery-pool lull) issues hundreds of short native operations, and on Node they ran back to
 * back in one task of up to 270 ms. Here, in the background lane only, once the lane's slice is
 * spent the operation starts after a host turn, so timers and transport get a task between two
 * native operations, as on the browser host. A turn is taken only between complete operations,
 * never inside a transaction, and the operation itself rechecks closure and currency as it
 * always does. Foreground and unclassified calls never wait and run exactly as before.
 * @param operation - The store operation, unchanged.
 * @returns The operation's own result when no turn is due (identical to calling it), else its
 * result after the turn.
 */
export function afterBackgroundSlice<T>(operation: () => T): T | Promise<Awaited<T>> {
	const turn = backgroundCheckpoint();
	return turn === undefined ? operation() : (turn.then(operation) as Promise<Awaited<T>>);
}

/**
 * The same slice boundary, for an owner that awaits it itself between two complete native
 * operations (never inside a transaction). Storage owners that must not name the node package
 * (the live-journal adapter, D.93.34 p4 governance) take it here, as they reach the room head.
 * @returns The host turn to await before the next operation, or undefined to continue in this task.
 */
export function backgroundSliceTurn(): Promise<void> | undefined {
	return backgroundCheckpoint();
}
