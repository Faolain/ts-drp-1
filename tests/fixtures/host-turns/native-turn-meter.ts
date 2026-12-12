/* eslint-disable @typescript-eslint/explicit-function-return-type -- Measurement fixture over native prototypes. */
import { createHook } from "node:async_hooks";
import { DatabaseSync, StatementSync } from "node:sqlite";

/** One measured host turn, bounded by check phases or individual scheduled tasks. */
export type NativeHostTurn = {
	/** Native SQLite statements from selected database files inside this one turn. */
	readonly statements: number;
	/** Longest single native statement, which exposes a busy-timeout wait. */
	readonly maxStatementMs: number;
	readonly wallMs: number;
	readonly cpuMs: number;
	/** Statements per named file class, when the meter was given classes. */
	readonly byClass: Readonly<Record<string, number>>;
};

const statementMethods = ["run", "get", "all", "iterate"] as const;
const statementOwners = new WeakMap<object, string>();
let ownersInstalled = false;
let active: ((location: string, elapsedMs: number) => void) | undefined;

function locationOf(database: DatabaseSync): string {
	try {
		return database.location() ?? ":memory:";
	} catch {
		return ":closed:";
	}
}

/**
 * Routes every native statement through one counter. Statements prepared before
 * this runs have no recorded owner, so install it before opening any store.
 * The wrappers call the original methods unchanged.
 */
export function installNativeStatementOwners(): void {
	if (ownersInstalled) return;
	ownersInstalled = true;
	const prepare = Reflect.get(DatabaseSync.prototype, "prepare") as (...args: unknown[]) => object;
	Reflect.set(DatabaseSync.prototype, "prepare", function (this: DatabaseSync, ...args: unknown[]) {
		const statement = Reflect.apply(prepare, this, args);
		statementOwners.set(statement, locationOf(this));
		return statement;
	});
	for (const name of statementMethods) {
		const original = Reflect.get(StatementSync.prototype, name) as (...args: unknown[]) => unknown;
		Reflect.set(StatementSync.prototype, name, function (this: StatementSync, ...args: unknown[]) {
			if (active === undefined) return Reflect.apply(original, this, args);
			const started = performance.now();
			try {
				return Reflect.apply(original, this, args);
			} finally {
				active?.(statementOwners.get(this) ?? ":unknown:", performance.now() - started);
			}
		});
	}
	const exec = Reflect.get(DatabaseSync.prototype, "exec") as (...args: unknown[]) => unknown;
	Reflect.set(DatabaseSync.prototype, "exec", function (this: DatabaseSync, ...args: unknown[]) {
		if (active === undefined) return Reflect.apply(exec, this, args);
		const started = performance.now();
		try {
			return Reflect.apply(exec, this, args);
		} finally {
			active?.(locationOf(this), performance.now() - started);
		}
	});
}

function observeHostTasks(sample: () => void) {
	// Promise continuations and next ticks drain within the current task.
	const tasks = new Set<number>();
	return createHook({
		init(id, type) {
			if (type === "Timeout" || type === "Immediate") tasks.add(id);
		},
		before(id) {
			if (tasks.has(id)) sample();
		},
		destroy(id) {
			tasks.delete(id);
		},
	}).enable();
}

/**
 * By default, counts native statements between consecutive check-phase samples.
 * For work that yields through timers and immediates, task mode observes their
 * callbacks directly. A due timer can run after an immediate but before the
 * next check phase, leaving no sample between those two host tasks.
 * @param options - Optional measurement scope.
 * @param options.taskBoundaries - Sample at each new timer or immediate callback instead of polling.
 * @param options.select - Counts only statements on database files it accepts.
 * @param options.classes - Named file classes whose statements each turn also counts.
 * @param options.onTurn - Runs at each turn boundary, where test work may join.
 * @returns A meter whose stop() ends the measurement.
 */
export function startNativeTurnMeter(
	options: {
		select?(location: string): boolean;
		/** Named file classes counted separately in every turn. */
		classes?: Readonly<Record<string, (location: string) => boolean>>;
	} & ({ taskBoundaries: true; onTurn?: never } | { taskBoundaries?: false; onTurn?(turn: number): void }) = {}
) {
	if (!ownersInstalled) throw new Error("NATIVE_STATEMENT_OWNERS_NOT_INSTALLED");
	if (active !== undefined) throw new Error("NATIVE_TURN_METER_BUSY");
	const classes = Object.entries(options.classes ?? {});
	let byClass: Record<string, number> = {};
	let statements = 0,
		maxStatementMs = 0,
		stopped = false,
		wall = performance.now(),
		cpu = process.cpuUsage();
	const turns: NativeHostTurn[] = [];
	active = (location, elapsedMs) => {
		for (const [name, matches] of classes) if (matches(location)) byClass[name] = (byClass[name] ?? 0) + 1;
		if (options.select !== undefined && !options.select(location)) return;
		statements++;
		maxStatementMs = Math.max(maxStatementMs, elapsedMs);
	};
	const close = () => {
		const at = performance.now(),
			used = process.cpuUsage(cpu);
		turns.push({ statements, maxStatementMs, wallMs: at - wall, cpuMs: (used.user + used.system) / 1000, byClass });
		byClass = {};
		statements = 0;
		maxStatementMs = 0;
		wall = at;
		cpu = process.cpuUsage();
	};
	const tick = () => {
		if (stopped) return;
		close();
		options.onTurn?.(turns.length);
		setImmediate(tick);
	};
	const hook = options.taskBoundaries === true ? observeHostTasks(close) : undefined;
	if (hook === undefined) setImmediate(tick);
	return {
		stop(): readonly NativeHostTurn[] {
			if (!stopped) {
				hook?.disable();
				close();
				stopped = true;
				active = undefined;
			}
			return turns;
		},
	};
}

/**
 * Summarizes one file class of a measurement taken with classes.
 * @param turns - Turns returned by a stopped meter.
 * @param name - Class name given to the meter.
 * @returns Busy turns of that class, its total, and its largest turn.
 */
export function summarizeNativeClass(turns: readonly NativeHostTurn[], name: string) {
	const counts = turns.map((turn) => turn.byClass[name] ?? 0).filter((count) => count > 0);
	return {
		busyTurns: counts.length,
		statements: counts.reduce((sum, count) => sum + count, 0),
		maxStatements: Math.max(0, ...counts),
		turns: counts,
	};
}

/**
 * Summarizes a measurement.
 * @param turns - Turns returned by a stopped meter.
 * @returns Busy turns, the native work in the largest one, and the longest statement.
 */
export function summarizeNativeTurns(turns: readonly NativeHostTurn[]) {
	const busy = turns.filter((turn) => turn.statements > 0);
	return {
		busyTurns: busy.length,
		statements: busy.reduce((sum, turn) => sum + turn.statements, 0),
		maxStatements: Math.max(0, ...busy.map((turn) => turn.statements)),
		maxStatementMs: Math.max(0, ...turns.map((turn) => turn.maxStatementMs)),
		maxCpuMs: Math.max(0, ...turns.map((turn) => turn.cpuMs)),
	};
}
