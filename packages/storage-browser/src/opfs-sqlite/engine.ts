import { hashDomain } from "@ts-drp/canonical";

import { readBrowserStorageManager } from "../internal/storage-manager.js";

const TEXT_ENCODER = new TextEncoder();
const OPFS_ROOM_ROOT_DIR = "drp-opfs-room-v1";
const OPFS_ROOM_DB_FILENAME = "/room.sqlite3";
const OPFS_SAHPOOL_INITIAL_CAPACITY = 4;

export type SqlParamValue = null | number | bigint | string | Uint8Array;
export type SqlRow = Record<string, unknown>;

export interface SqliteSyncStatement {
	get(...params: readonly SqlParamValue[]): SqlRow | undefined;
	all(...params: readonly SqlParamValue[]): SqlRow[];
	run(...params: readonly SqlParamValue[]): Readonly<{ changes: number }>;
	iterate(...params: readonly SqlParamValue[]): IterableIterator<SqlRow>;
	finalize(): void;
}

export interface SqliteSyncDb {
	readonly backendKind: "opfs-sahpool" | "injected-test";
	readonly databaseName: string;
	readonly journalMode: string;
	readonly synchronous: number;
	exec(sql: string): void;
	prepare(sql: string): SqliteSyncStatement;
	function(name: string, fn: (...args: unknown[]) => unknown): void;
	changes(): number;
	close(): void;
	readonly closed: boolean;
}

export class OpfsSqliteError extends Error {
	readonly code: string;

	constructor(code: string, message: string, options?: ErrorOptions) {
		super(message, options);
		this.name = "OpfsSqliteError";
		this.code = code;
	}
}

/**
 * Runs a synchronous operation immediately and returns its result as a Promise,
 * converting synchronous throws into rejected Promises to preserve `async` semantics.
 */
export function syncPromise<T>(fn: () => T | PromiseLike<T>): Promise<T> {
	return new Promise<T>((resolve) => {
		resolve(fn());
	});
}

export function bytesToHex(bytes: Uint8Array): string {
	let out = "";
	for (const byte of bytes) {
		out += byte.toString(16).padStart(2, "0");
	}
	return out;
}

export function randomHex(byteLength = 16): string {
	const buf = new Uint8Array(byteLength);
	globalThis.crypto.getRandomValues(buf);
	return bytesToHex(buf);
}

export function sha256Hex(domain: string, bytes: Uint8Array): string {
	return bytesToHex(hashDomain(domain, bytes));
}

export function opfsRoomIdentity(databaseName: string): Readonly<{
	readonly slug: string;
	readonly directory: string;
	readonly vfsName: string;
}> {
	if (typeof databaseName !== "string" || databaseName.length === 0 || databaseName.includes("\0")) {
		throw new TypeError("INVALID_DATABASE_NAME");
	}
	const normalized =
		databaseName.endsWith("--ahe") && databaseName.length > 5 ? databaseName.slice(0, -5) : databaseName;
	const digest = sha256Hex("ts-drp-opfs-room-dir-v1", TEXT_ENCODER.encode(normalized));
	const slug = digest.slice(0, 32);
	return Object.freeze({
		slug,
		directory: `/${OPFS_ROOM_ROOT_DIR}/${slug}`,
		vfsName: `drp-sah-${slug.slice(0, 20)}`,
	});
}

/**
 * Detects whether the current runtime supports SQLite-WASM `opfs-sahpool` inside a DedicatedWorker.
 * Requires NO COOP/COEP headers and NO SharedArrayBuffer.
 */
export function detectOpfsSahpoolSupport(): boolean {
	if (injectedTestEngine !== undefined) return injectedTestEngine.supported !== false;
	const dedicatedWorkerCtor = Reflect.get(globalThis, "DedicatedWorkerGlobalScope") as
		| (new (...args: unknown[]) => unknown)
		| undefined;
	const workerCtor = Reflect.get(globalThis, "WorkerGlobalScope") as (new (...args: unknown[]) => unknown) | undefined;
	const inDedicatedWorker =
		typeof dedicatedWorkerCtor === "function"
			? globalThis instanceof dedicatedWorkerCtor
			: typeof workerCtor === "function" && globalThis instanceof workerCtor;
	if (!inDedicatedWorker) return false;
	const storage = readBrowserStorageManager();
	if (storage === undefined || typeof storage.getDirectory !== "function") return false;
	const fileHandleCtor = Reflect.get(globalThis, "FileSystemFileHandle") as
		| { prototype?: { createSyncAccessHandle?: unknown } }
		| undefined;
	if (typeof fileHandleCtor?.prototype?.createSyncAccessHandle !== "function") return false;
	if (typeof WebAssembly === "undefined" || typeof WebAssembly.instantiate !== "function") return false;
	return true;
}

function readErrorName(error: unknown): unknown {
	return error instanceof DOMException
		? error.name
		: error !== null && typeof error === "object"
			? Reflect.get(error, "name")
			: undefined;
}

function isOpfsRootUnavailableError(error: unknown): boolean {
	const name = readErrorName(error);
	// Safari Private Browsing / WebKit non-persistent contexts expose `navigator.storage.getDirectory`
	// and `FileSystemFileHandle.prototype.createSyncAccessHandle`, yet `getDirectory()` rejects with
	// `UnknownError` (and sandboxed/private origins in WebKit/Gecko can reject with `SecurityError`
	// or `NotAllowedError`).
	return name === "SecurityError" || name === "NotAllowedError" || name === "UnknownError";
}

/**
 * Checks asynchronously whether the origin's OPFS root directory is actually accessible.
 * Distinguishes persistent WebKit/Safari contexts (where `opfs-sahpool` works) from ephemeral /
 * Private Browsing contexts where `navigator.storage.getDirectory()` exists as a function but rejects.
 * @returns Whether `navigator.storage.getDirectory()` resolves in the current browsing context.
 */
export async function isOpfsStorageAvailable(): Promise<boolean> {
	if (injectedTestEngine !== undefined) return injectedTestEngine.supported !== false;
	const storage = readBrowserStorageManager();
	if (storage === undefined || typeof storage.getDirectory !== "function") return false;
	try {
		await storage.getDirectory();
		return true;
	} catch (error) {
		if (isOpfsRootUnavailableError(error)) {
			return false;
		}
		throw new OpfsSqliteError("OPFS_ACCESS_FAILED", "failed to probe OPFS root directory", {
			cause: error,
		});
	}
}

/**
 * Checks whether an OPFS SQLite room directory already exists for `databaseName` WITHOUT creating
 * any files or acquiring any SyncAccessHandle locks (split-brain guard).
 */
export async function opfsRoomDirectoryExists(databaseName: string): Promise<boolean> {
	if (injectedTestEngine !== undefined) {
		return injectedTestEngine.exists(databaseName);
	}
	const storage = readBrowserStorageManager();
	if (storage === undefined || typeof storage.getDirectory !== "function") return false;
	let root: FileSystemDirectoryHandle;
	try {
		root = await storage.getDirectory();
	} catch (error) {
		if (isOpfsRootUnavailableError(error)) {
			return false;
		}
		throw new OpfsSqliteError("OPFS_ACCESS_FAILED", `failed to inspect OPFS room directory for ${databaseName}`, {
			cause: error,
		});
	}
	try {
		const parent = await root.getDirectoryHandle(OPFS_ROOM_ROOT_DIR, { create: false });
		const { slug } = opfsRoomIdentity(databaseName);
		await parent.getDirectoryHandle(slug, { create: false });
		return true;
	} catch (error) {
		const name = readErrorName(error);
		if (name === "NotFoundError" || name === "TypeMismatchError") {
			return false;
		}
		throw new OpfsSqliteError("OPFS_ACCESS_FAILED", `failed to inspect OPFS room directory for ${databaseName}`, {
			cause: error,
		});
	}
}

export interface InjectedOpfsSqliteTestEngine {
	readonly supported?: boolean;
	open(databaseName: string): Promise<SqliteSyncDb>;
	exists(databaseName: string): Promise<boolean>;
}

let injectedTestEngine: InjectedOpfsSqliteTestEngine | undefined;

/**
 * Test-only hook for exercising the full 24-table OPFS SQLite room database stack in Node Vitest.
 */
export function setOpfsSqliteTestEngineForTests(engine: InjectedOpfsSqliteTestEngine | undefined): void {
	injectedTestEngine = engine;
}

// ============================================================================
// Official @sqlite.org/sqlite-wasm `opfs-sahpool` DedicatedWorker Runtime
// ============================================================================

interface WasmPreparedStatement {
	bind(binding: unknown): WasmPreparedStatement;
	step(): boolean;
	get(target: Record<string, unknown>): Record<string, unknown>;
	reset(clearBindings?: boolean): void;
	finalize(): number | undefined;
}

interface WasmDatabase {
	exec(sql: string): void;
	prepare(sql: string): WasmPreparedStatement;
	createFunction(name: string, fn: (ctxPtr: number, ...args: unknown[]) => unknown): WasmDatabase;
	changes(): number;
	close(): void;
}

interface WasmSAHPoolUtil {
	OpfsSAHPoolDb: new (filename: string) => WasmDatabase;
	pauseVfs(): WasmSAHPoolUtil;
	isPaused(): boolean;
	unpauseVfs(): Promise<WasmSAHPoolUtil>;
	getCapacity(): number;
	reserveMinimumCapacity(min: number): Promise<number>;
}

interface WasmSqlite3Api {
	installOpfsSAHPoolVfs(opts: {
		name?: string;
		directory?: string;
		clearOnInit?: boolean;
		preserveOnInitFailure?: boolean;
		initialCapacity?: number;
	}): Promise<WasmSAHPoolUtil>;
}

let sqlite3Promise: Promise<WasmSqlite3Api> | undefined;
/**
 * The last write each room database's files were refused for want of quota. SQLite itself only answers "disk I/O
 * error"; its file layer tells the reason to the configured error log alone, with the VFS name in front.
 */
const quotaRefusals = new Map<string, Error>();
function noteFileError(label: unknown, error: unknown): void {
	if (typeof label !== "string" || !(error instanceof Error || error instanceof DOMException)) return;
	// A short write, which the file layer reports this way, means the same.
	if (error.name === "QuotaExceededError" || error.message.includes("Unknown write() failure"))
		quotaRefusals.set(label.replace(/:$/u, ""), error);
}
/**
 * Runs one database call; a failure for want of quota says so.
 * @param vfsName - The database's file layer.
 * @param call - The call.
 * @returns Its result.
 */
function sayingWhenFull<Result>(vfsName: string, call: () => Result): Result {
	quotaRefusals.delete(vfsName);
	try {
		return call();
	} catch (error) {
		const refusal = quotaRefusals.get(vfsName);
		if (refusal === undefined) throw error;
		throw new OpfsSqliteError("OPFS_STORAGE_FULL", "the browser has no storage left for this site", {
			cause: new DOMException(refusal.message, "QuotaExceededError"),
		});
	}
}
const workerPoolCache = new Map<string, WasmSAHPoolUtil>();

async function loadSqlite3Wasm(): Promise<WasmSqlite3Api> {
	if (sqlite3Promise !== undefined) return sqlite3Promise;
	sqlite3Promise = (async (): Promise<WasmSqlite3Api> => {
		const mod = (await import("@sqlite.org/sqlite-wasm")) as unknown as {
			default(opts?: Record<string, unknown>): Promise<WasmSqlite3Api>;
		};
		const init = mod.default;
		if (typeof init !== "function") {
			throw new OpfsSqliteError("OPFS_SQLITE_INIT_FAILED", "@sqlite.org/sqlite-wasm default export unavailable");
		}
		Reflect.set(globalThis, "sqlite3ApiConfig", {
			error: (...details: unknown[]): void => {
				noteFileError(details[0], details[1]);
				console.error(...details);
			},
		});
		return init({
			print: () => undefined,
			printErr: () => undefined,
		});
	})();
	sqlite3Promise.catch(() => {
		sqlite3Promise = undefined;
	});
	return sqlite3Promise;
}

function normalizeParam(value: SqlParamValue): unknown {
	if (value === null || typeof value === "string" || typeof value === "number" || typeof value === "bigint") {
		return value;
	}
	if (value instanceof Uint8Array) {
		return value.byteOffset === 0 && value.byteLength === value.buffer.byteLength && value.buffer instanceof ArrayBuffer
			? value
			: new Uint8Array(value);
	}
	return value;
}

function normalizeRow(raw: Record<string, unknown>): SqlRow {
	const out: SqlRow = {};
	for (const key of Object.keys(raw)) {
		const value = raw[key];
		if (typeof value === "bigint") {
			out[key] = Number(value);
		} else if (value instanceof Uint8Array) {
			out[key] =
				value.byteOffset === 0 && value.byteLength === value.buffer.byteLength && value.buffer instanceof ArrayBuffer
					? value
					: new Uint8Array(value);
		} else {
			out[key] = value;
		}
	}
	return out;
}

function wrapWasmStatement(db: WasmDatabase, stmt: WasmPreparedStatement, vfsName: string): SqliteSyncStatement {
	let finalized = false;
	const bindAll = (params: readonly SqlParamValue[]): void => {
		if (finalized) throw new OpfsSqliteError("STATEMENT_FINALIZED", "SQLite statement already finalized");
		stmt.reset(true);
		if (params.length > 0) {
			stmt.bind(params.map(normalizeParam));
		}
	};
	return {
		get(...params: readonly SqlParamValue[]): SqlRow | undefined {
			bindAll(params);
			try {
				if (!stmt.step()) return undefined;
				return normalizeRow(stmt.get({}));
			} finally {
				stmt.reset(true);
			}
		},
		all(...params: readonly SqlParamValue[]): SqlRow[] {
			bindAll(params);
			const rows: SqlRow[] = [];
			try {
				while (stmt.step()) {
					rows.push(normalizeRow(stmt.get({})));
				}
				return rows;
			} finally {
				stmt.reset(true);
			}
		},
		run(...params: readonly SqlParamValue[]): Readonly<{ changes: number }> {
			bindAll(params);
			return sayingWhenFull(vfsName, () => {
				try {
					stmt.step();
					return Object.freeze({ changes: db.changes() });
				} finally {
					stmt.reset(true);
				}
			});
		},
		*iterate(...params: readonly SqlParamValue[]): IterableIterator<SqlRow> {
			bindAll(params);
			try {
				while (stmt.step()) {
					yield normalizeRow(stmt.get({}));
				}
			} finally {
				stmt.reset(true);
			}
		},
		finalize(): void {
			if (finalized) return;
			finalized = true;
			try {
				stmt.finalize();
			} catch {
				// Ignore double-finalize on teardown.
			}
		},
	};
}

function isLockContentionError(error: unknown): boolean {
	if (error === null || typeof error !== "object") return false;
	const name = String(Reflect.get(error, "name") ?? "");
	const msg = String(Reflect.get(error, "message") ?? "");
	return (
		name === "NoModificationAllowedError" ||
		name === "InvalidStateError" ||
		/NoModificationAllowedError|createSyncAccessHandle|exclusive|busy|locked|already.*open/iu.test(msg)
	);
}

/**
 * Opens the exclusive per-room `opfs-sahpool` SQLite-WASM database handle.
 * Satisfies G12 via OS-level exclusive `FileSystemSyncAccessHandle` locks on the room's
 * dedicated OPFS directory and G1/G14/G15 via `PRAGMA synchronous=FULL` (`SyncAccessHandle.flush()`).
 */
export async function openOpfsSqliteDatabase(databaseName: string): Promise<SqliteSyncDb> {
	if (injectedTestEngine !== undefined) {
		return injectedTestEngine.open(databaseName);
	}
	if (!detectOpfsSahpoolSupport()) {
		throw new OpfsSqliteError(
			"OPFS_SAHPOOL_UNAVAILABLE",
			"opfs-sahpool requires a DedicatedWorker with OPFS FileSystemSyncAccessHandle support"
		);
	}
	const { directory, vfsName } = opfsRoomIdentity(databaseName);
	const sqlite3 = await loadSqlite3Wasm();
	let poolUtil = workerPoolCache.get(directory);
	try {
		if (poolUtil !== undefined) {
			if (!poolUtil.isPaused()) {
				throw new OpfsSqliteError("OPFS_LOCK_CONTENTION", `OPFS room database already locked: ${databaseName}`);
			}
			await poolUtil.unpauseVfs();
		} else {
			poolUtil = await sqlite3.installOpfsSAHPoolVfs({
				name: vfsName,
				directory,
				clearOnInit: false,
				preserveOnInitFailure: true,
				initialCapacity: OPFS_SAHPOOL_INITIAL_CAPACITY,
			});
			workerPoolCache.set(directory, poolUtil);
		}
	} catch (error) {
		if (error instanceof OpfsSqliteError) throw error;
		if (isLockContentionError(error)) {
			throw new OpfsSqliteError("OPFS_LOCK_CONTENTION", `OPFS SyncAccessHandle exclusively held: ${databaseName}`, {
				cause: error,
			});
		}
		throw new OpfsSqliteError("OPFS_SAHPOOL_OPEN_FAILED", `Failed to open OPFS SAHPool VFS: ${databaseName}`, {
			cause: error,
		});
	}

	let rawDb: WasmDatabase | undefined;
	try {
		if (poolUtil.getCapacity() < OPFS_SAHPOOL_INITIAL_CAPACITY) {
			await poolUtil.reserveMinimumCapacity(OPFS_SAHPOOL_INITIAL_CAPACITY);
		}
		rawDb = new poolUtil.OpfsSAHPoolDb(OPFS_ROOM_DB_FILENAME);
		rawDb.exec("PRAGMA foreign_keys = ON;");
		// The room's dedicated OPFS SAHPool VFS is already exclusively owned by this single
		// DedicatedWorker connection (OS-level FileSystemSyncAccessHandle locks). Keeping
		// locking_mode=EXCLUSIVE + a 16 MiB WASM page cache eliminates per-SELECT xLock/xRead/xUnlock
		// round-trips into OPFS while preserving synchronous=FULL crash-atomicity on every COMMIT.
		rawDb.exec("PRAGMA locking_mode = EXCLUSIVE;");
		rawDb.exec("PRAGMA cache_size = -16384;");
		// PERSIST zeroes the rollback journal header in-place instead of calling SyncAccessHandle.truncate()
		// (ftruncate + inode/extent metadata fsync on every commit) while preserving 100% synchronous=FULL
		// crash-atomicity via SyncAccessHandle.flush() without WAL shared memory or COOP/COEP headers.
		rawDb.exec("PRAGMA journal_mode = PERSIST;");
		// Bound the persistent rollback journal to 1 MiB so large snapshot reclamation
		// transactions cannot retain arbitrarily large OPFS quota while normal small
		// transactions avoid per-commit ftruncate/extent metadata fsyncs.
		rawDb.exec("PRAGMA journal_size_limit = 1048576;");
		rawDb.exec("PRAGMA synchronous = FULL;");
		rawDb.exec("PRAGMA temp_store = MEMORY;");
		const jmStmt = rawDb.prepare("PRAGMA journal_mode;");
		let journalMode = "";
		try {
			if (jmStmt.step()) {
				const row = jmStmt.get({});
				journalMode = String(row.journal_mode ?? Object.values(row)[0] ?? "").toLowerCase();
			}
		} finally {
			jmStmt.finalize();
		}
		const syncStmt = rawDb.prepare("PRAGMA synchronous;");
		let synchronous = -1;
		try {
			if (syncStmt.step()) {
				const row = syncStmt.get({});
				synchronous = Number(row.synchronous ?? Object.values(row)[0] ?? -1);
			}
		} finally {
			syncStmt.finalize();
		}
		if (synchronous !== 2) {
			throw new OpfsSqliteError(
				"ROOM_DATABASE_UNSUPPORTED_DURABILITY",
				`Expected PRAGMA synchronous=FULL (2), observed ${String(synchronous)}`
			);
		}
		if (!["truncate", "persist", "delete", "wal"].includes(journalMode)) {
			throw new OpfsSqliteError(
				"ROOM_DATABASE_UNSUPPORTED_DURABILITY",
				`Unexpected PRAGMA journal_mode=${journalMode}`
			);
		}

		const db = rawDb;
		const activePool = poolUtil;
		const statements = new Map<string, SqliteSyncStatement>();
		let isClosed = false;

		const assertOpen = (): void => {
			if (isClosed) throw new OpfsSqliteError("STORE_CLOSED", "OPFS SQLite database is closed");
		};

		return {
			backendKind: "opfs-sahpool",
			databaseName,
			journalMode,
			synchronous,
			get closed(): boolean {
				return isClosed;
			},
			exec(sql: string): void {
				assertOpen();
				sayingWhenFull(vfsName, () => db.exec(sql));
			},
			prepare(sql: string): SqliteSyncStatement {
				assertOpen();
				let cached = statements.get(sql);
				if (cached === undefined) {
					cached = wrapWasmStatement(db, db.prepare(sql), vfsName);
					statements.set(sql, cached);
				}
				return cached;
			},
			function(name: string, fn: (...args: unknown[]) => unknown): void {
				assertOpen();
				db.createFunction(name, (_ctxPtr: number, ...args: unknown[]) => {
					const converted = args.map((v) => (typeof v === "bigint" ? Number(v) : v));
					return fn(...converted);
				});
			},
			changes(): number {
				assertOpen();
				return db.changes();
			},
			close(): void {
				if (isClosed) return;
				isClosed = true;
				for (const stmt of statements.values()) {
					stmt.finalize();
				}
				statements.clear();
				try {
					db.close();
				} finally {
					try {
						if (!activePool.isPaused()) activePool.pauseVfs();
					} catch {
						// Best-effort release of OPFS handles on close.
					}
				}
			},
		};
	} catch (error) {
		try {
			rawDb?.close();
		} catch {
			// Preserve primary failure.
		}
		try {
			if (!poolUtil.isPaused()) poolUtil.pauseVfs();
		} catch {
			// Preserve primary failure.
		}
		throw error;
	}
}
