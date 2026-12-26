/** A device's disk for the native stores: it can be full, damaged, or cut off with the process that used it. */
import { cpSync, mkdirSync } from "node:fs";
import { DatabaseSync, StatementSync } from "node:sqlite";

import {
	enableDurableHostTestControls,
	gateDurableWorkerRuns,
	takeDurableWorkerRun,
} from "../../../packages/storage-node/src/test-instrumentation.js";

interface Fault {
	readonly directory: string;
	readonly files: RegExp;
	readonly kind: "full" | "refusing" | "corrupt";
	/** What a "refusing" and a "corrupt" fault fail at. */
	readonly writes: RegExp;
	/** How many of them still go through first. */
	passing: number;
}

const UNBOUNDED_PAGES = 1_073_741_823;
const databases = new Map<DatabaseSync, string>();
const statements = new WeakMap<StatementSync, DatabaseSync>();
let faults: readonly Fault[] = [];
const WRITES = /^\s*(?:INSERT|UPDATE|REPLACE)/iu;
const FAILURES = {
	refusing: { errcode: 13, message: "database or disk is full" },
	corrupt: { errcode: 11, message: "database disk image is malformed" },
} as const;

const native = {
	exec: DatabaseSync.prototype.exec,
	prepare: DatabaseSync.prototype.prepare,
	run: StatementSync.prototype.run,
};
const inside = (path: string, directory: string): boolean => path.startsWith(`${directory}/`);
const faultOf = (path: string): Fault | undefined =>
	faults.find((fault) => inside(path, fault.directory) && fault.files.test(path));

/** SQLite's own bound: a database that may not grow answers "database or disk is full", and rolls back. */
function bound(database: DatabaseSync, full: boolean): void {
	const { page_count: pages } = native.prepare.call(database, "PRAGMA page_count").get() as { page_count: number };
	native.exec.call(database, `PRAGMA max_page_count=${full ? pages : UNBOUNDED_PAGES}`);
}

function observe(database: DatabaseSync, sql: string, runs = true): void {
	let path = databases.get(database);
	if (path === undefined) {
		path = database.location() ?? "";
		databases.set(database, path);
		if (faultOf(path)?.kind === "full") bound(database, true);
	}
	const fault = faultOf(path);
	if (fault === undefined || fault.kind === "full" || !fault.writes.test(sql)) return;
	if (fault.passing > 0) {
		if (runs) fault.passing -= 1;
		return;
	}
	const { errcode, message } = FAILURES[fault.kind];
	throw Object.assign(new Error(message), { code: "ERR_SQLITE_ERROR", errcode, errstr: message });
}

/**
 * The journal writes in a worker thread, on connections of its own that this thread cannot bound: there, each write
 * asks here first. Only the message of a failure reaches the worker, so damage is not told there.
 */
function gateWorker(): void {
	const applies = faults.some((fault) => fault.kind !== "corrupt");
	gateDurableWorkerRuns(
		applies
			? ({ location, sql }): void => {
					const fault = faultOf(location ?? "");
					if (fault !== undefined && fault.kind !== "corrupt" && fault.writes.test(sql))
						throw new Error(FAILURES.refusing.message);
				}
			: undefined
	);
}

/** Watches every database this process opens from now on. */
export function installDisk(): void {
	enableDurableHostTestControls();
	DatabaseSync.prototype.prepare = function (this: DatabaseSync, ...input): StatementSync {
		observe(this, input[0], false);
		const statement = native.prepare.apply(this, input);
		statements.set(statement, this);
		return statement;
	};
	StatementSync.prototype.run = function (
		this: StatementSync,
		...input: Parameters<StatementSync["run"]>
	): ReturnType<StatementSync["run"]> {
		takeDurableWorkerRun();
		const database = statements.get(this);
		if (database !== undefined) observe(database, this.sourceSQL);
		return native.run.apply(this, input);
	};
	DatabaseSync.prototype.exec = function (this: DatabaseSync, sql): void {
		observe(this, sql);
		native.exec.call(this, sql);
	};
}

function apply(directory: string): void {
	for (const [database, path] of databases)
		if (!database.isOpen) databases.delete(database);
		else if (inside(path, directory)) bound(database, faultOf(path)?.kind === "full");
}

/**
 * The disk under a directory is full: no database file there can grow.
 * @param directory - The device's directory.
 */
export function fillDisk(directory: string): void {
	faults = [...faults, { directory, files: /./u, kind: "full", writes: WRITES, passing: 0 }];
	apply(directory);
	gateWorker();
}

/**
 * One store finds the disk full at its next write, whatever room its file has left inside.
 * @param directory - The device's directory.
 * @param files - The store's files.
 * @param writes - Only these statements.
 * @param passing - How many of them still go through first.
 */
export function refuseWrites(directory: string, files: RegExp, writes = WRITES, passing = 0): void {
	faults = [...faults, { directory, files, kind: "refusing", writes, passing }];
	gateWorker();
}

/**
 * Writes under a directory find a damaged database.
 * @param directory - The device's directory.
 */
export function damageDisk(directory: string): void {
	faults = [...faults, { directory, files: /./u, kind: "corrupt", writes: WRITES, passing: 0 }];
}

/**
 * There is room again (or the damage is gone).
 * @param directory - The device's directory.
 */
export function freeDisk(directory: string): void {
	faults = faults.filter((fault) => fault.directory !== directory);
	apply(directory);
	gateWorker();
}

let ignoring = false;

/**
 * The dead process's code still runs here and finds its own handles closed. Nobody is left to handle that, so it
 * would fail the run; every other unhandled failure still does.
 */
function ignoreDeadProcess(): void {
	if (ignoring) return;
	ignoring = true;
	const cutOff = (error: unknown): boolean =>
		error instanceof AggregateError
			? error.errors.length > 0 && error.errors.every(cutOff)
			: error instanceof Error && error.message === "database is not open";
	for (const event of ["unhandledRejection", "uncaughtException"]) {
		const listeners = process.rawListeners(event);
		process.removeAllListeners(event);
		for (const listener of listeners)
			process.on(event, (error: unknown, ...rest: unknown[]) => {
				if (!cutOff(error)) Reflect.apply(listener, process, [error, ...rest]);
			});
	}
}

/**
 * What a crash of the device's process leaves: every database handle is cut at once, and the files as they are at
 * that moment are the ones the next process opens.
 * @param directory - The crashed process's directory.
 * @param next - The next process's directory.
 */
export function crashDisk(directory: string, next: string): void {
	ignoreDeadProcess();
	mkdirSync(next, { recursive: true });
	cpSync(directory, next, { recursive: true });
	for (const [database, path] of databases)
		if (inside(path, directory)) {
			if (database.isOpen) database.close();
			databases.delete(database);
		}
}
