/**
 * Measurement seam: per-move spans along a move's critical path (issue, local admission, send, receive,
 * admission, visible). Unset unless a measurement installs a sink (tests/move-trace-native.test.ts); the
 * hot path only compares this module binding with undefined, and nothing it records is ever consulted for
 * a result. Never authority.
 *
 * A span belongs to one move on one peer. A move is keyed on its issuing peer by `L:<author8>:<logicalTime>`
 * until its row digest is known (`bind`), and on a receiving peer by the row digest (hex). `kind` says
 * whether the span is the move's own work ("cpu") or the move waiting on something else ("wait"); `on`
 * names what a wait waited on (a queue, a lock, a lull step, a storage transaction, a timer).
 */
export type MoveTraceKind = "cpu" | "wait";

export interface MoveTraceSpan {
	/** The peer that did the work (its author, first 8 characters). */
	readonly peer: string;
	/** The move keys the span belongs to (a batch carries several). */
	readonly moves: readonly string[];
	readonly name: string;
	readonly kind: MoveTraceKind;
	readonly on?: string;
	/** performance.now() milliseconds. */
	readonly start: number;
	readonly end: number;
	/** Process CPU (user + system, ms) consumed while the span was open, by anything in the process. */
	readonly cpuMs?: number;
	readonly args?: Readonly<Record<string, unknown>>;
}

export interface MoveTraceSink {
	span(span: MoveTraceSpan): void;
	/** Ties an issuing peer's local key to the row digest it became. */
	bind(peer: string, key: string, digest: string): void;
}

/** The installed sink; undefined (the default) turns every call site into a single comparison. */
export let activeMoveTrace: MoveTraceSink | undefined;

/**
 * Installs (or, with undefined, removes) the sink.
 * @param sink - The measurement's sink.
 * @returns The sink it replaced.
 */
export function installMoveTraceSink(sink: MoveTraceSink | undefined): MoveTraceSink | undefined {
	const previous = activeMoveTrace;
	activeMoveTrace = sink;
	return previous;
}

const processCpu = (): number => {
	const usage = (
		globalThis as { process?: { cpuUsage?: () => { user: number; system: number } } }
	).process?.cpuUsage?.();
	return usage === undefined ? 0 : (usage.user + usage.system) / 1000;
};

/** An open span's start marks. */
export interface MoveTraceMark {
	readonly start: number;
	readonly cpu: number;
}

/**
 * Opens a span (call only when activeMoveTrace is set).
 * @returns Its start marks.
 */
export function moveTraceOpen(): MoveTraceMark {
	return { start: performance.now(), cpu: processCpu() };
}

/**
 * Closes a span opened with moveTraceOpen and hands it to the sink, if one is still installed.
 * @param mark - The open marks.
 * @param peer - The peer.
 * @param moves - The move keys.
 * @param name - The stage.
 * @param kind - Work or waiting.
 * @param on - What a wait waited on.
 * @param args - Extra fields.
 */
export function moveTraceClose(
	mark: MoveTraceMark,
	peer: string,
	moves: readonly string[],
	name: string,
	kind: MoveTraceKind,
	on?: string,
	args?: Readonly<Record<string, unknown>>
): void {
	const sink = activeMoveTrace;
	if (sink === undefined || moves.length === 0) return;
	try {
		sink.span({
			peer,
			moves,
			name,
			kind,
			...(on === undefined ? {} : { on }),
			start: mark.start,
			end: performance.now(),
			cpuMs: processCpu() - mark.cpu,
			...(args === undefined ? {} : { args }),
		});
	} catch {
		// Measurement never affects the traced work.
	}
}

/**
 * Runs `work` inside a span when a sink is installed; otherwise runs it directly.
 * @param peer - The peer.
 * @param moves - The move keys (a function, evaluated only when tracing).
 * @param name - The stage.
 * @param kind - Work or waiting.
 * @param on - What a wait waits on.
 * @param work - The traced work.
 * @returns The work's result.
 */
export async function moveTraced<Result>(
	peer: string,
	moves: () => readonly string[],
	name: string,
	kind: MoveTraceKind,
	on: string | undefined,
	work: () => Promise<Result>
): Promise<Result> {
	if (activeMoveTrace === undefined) return work();
	const mark = moveTraceOpen();
	try {
		return await work();
	} finally {
		moveTraceClose(mark, peer, moves(), name, kind, on);
	}
}

/**
 * The issuing peer's key of a move.
 * @param author - The issuing author.
 * @param logicalTime - The move's logical time.
 * @returns The key.
 */
export function localMoveKey(author: string, logicalTime: number): string {
	return `L:${author.slice(0, 8)}:${logicalTime}`;
}
