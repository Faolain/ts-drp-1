import {
	opfsRoomIdentity,
	OpfsSqliteError,
	type SqliteSyncDb,
	type SqlParamValue,
	type SqlRow,
} from "@ts-drp/storage-browser/maintenance";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";

export interface MockOpfsSahpoolEngine {
	heldLocks: Set<string>;
	existingDirs: Set<string>;
	readonly commitCount: number;
	resetCommitCount(): void;
	filePathFor(databaseName: string): string;
	openRawForTest(databaseName: string): DatabaseSync;
	engine: {
		supported: boolean;
		open(databaseName: string): Promise<SqliteSyncDb>;
		exists(databaseName: string): Promise<boolean>;
	};
}

/**
 * In-process SQLite engine backed by real `node:sqlite` DatabaseSync on disk,
 * enforcing the exact OS-level exclusive `FileSystemSyncAccessHandle` lock semantics
 * of `opfs-sahpool` (G12): a second open on the same room path while held throws
 * `OpfsSqliteError("OPFS_LOCK_CONTENTION")`, and close releases the lock cleanly
 * while preserving all committed SQLite data on disk.
 * @param rootDir - Temporary directory for the test database.
 * @param onGet - Optional observer of single-row queries and the room they read.
 * @returns An injectable engine and test controls.
 */
export function createMockOpfsSahpoolEngine(
	rootDir: string,
	onGet?: (sql: string, roomPath: string) => void
): MockOpfsSahpoolEngine {
	const heldLocks = new Set<string>();
	const existingDirs = new Set<string>();
	const rawDbs = new Map<string, DatabaseSync>();
	let commitCount = 0;

	const wrapDb = (roomPath: string, raw: DatabaseSync): SqliteSyncDb => {
		let closed = false;
		const stmtCache = new Map<string, ReturnType<DatabaseSync["prepare"]>>();
		const getStmt = (sql: string): ReturnType<DatabaseSync["prepare"]> => {
			let stmt = stmtCache.get(sql);
			if (stmt === undefined) {
				stmt = raw.prepare(sql);
				stmtCache.set(sql, stmt);
			}
			return stmt;
		};
		return {
			backendKind: "injected-test",
			databaseName: roomPath,
			get journalMode(): string {
				return String(
					(raw.prepare("PRAGMA journal_mode").get() as { journal_mode?: unknown } | undefined)?.journal_mode ??
						"persist"
				);
			},
			get closed(): boolean {
				return closed;
			},
			get synchronous(): number {
				return Number(
					(raw.prepare("PRAGMA synchronous").get() as { synchronous?: unknown } | undefined)?.synchronous ?? 0
				);
			},
			exec(sql: string): void {
				if (closed) throw new OpfsSqliteError("STORE_CLOSED", "SQLite DB closed");
				if (sql.trim().toUpperCase() === "COMMIT") {
					commitCount++;
				}
				raw.exec(sql);
			},
			prepare(sql: string): ReturnType<SqliteSyncDb["prepare"]> {
				return {
					get(...params: readonly SqlParamValue[]): SqlRow | undefined {
						if (closed) throw new OpfsSqliteError("STORE_CLOSED", "SQLite DB closed");
						onGet?.(sql, roomPath);
						const row = getStmt(sql).get(...(params as never[]));
						return row === undefined ? undefined : (row as SqlRow);
					},
					all(...params: readonly SqlParamValue[]): SqlRow[] {
						if (closed) throw new OpfsSqliteError("STORE_CLOSED", "SQLite DB closed");
						return getStmt(sql).all(...(params as never[])) as SqlRow[];
					},
					run(...params: readonly SqlParamValue[]): { changes: number } {
						if (closed) throw new OpfsSqliteError("STORE_CLOSED", "SQLite DB closed");
						const res = getStmt(sql).run(...(params as never[]));
						return { changes: Number(res.changes) };
					},
					*iterate(...params: readonly SqlParamValue[]): IterableIterator<SqlRow> {
						if (closed) throw new OpfsSqliteError("STORE_CLOSED", "SQLite DB closed");
						for (const row of getStmt(sql).all(...(params as never[])) as SqlRow[]) {
							yield row;
						}
					},
					finalize(): void {
						// Cached per connection.
					},
				};
			},
			function(name: string, fn: (...args: unknown[]) => unknown): void {
				if (closed) throw new OpfsSqliteError("STORE_CLOSED", "SQLite DB closed");
				raw.function(name, fn as never);
			},
			changes(): number {
				if (closed) throw new OpfsSqliteError("STORE_CLOSED", "SQLite DB closed");
				return Number((raw.prepare("SELECT changes() AS c").get() as { c?: unknown } | undefined)?.c ?? 0);
			},
			close(): void {
				if (closed) return;
				closed = true;
				stmtCache.clear();
				try {
					raw.close();
				} finally {
					heldLocks.delete(roomPath);
					rawDbs.delete(roomPath);
				}
			},
		};
	};

	return {
		heldLocks,
		existingDirs,
		get commitCount(): number {
			return commitCount;
		},
		resetCommitCount(): void {
			commitCount = 0;
		},
		filePathFor(databaseName: string): string {
			const id = opfsRoomIdentity(databaseName);
			return join(rootDir, `${id.slug}.sqlite`);
		},
		openRawForTest(databaseName: string): DatabaseSync {
			const id = opfsRoomIdentity(databaseName);
			return new DatabaseSync(join(rootDir, `${id.slug}.sqlite`));
		},
		engine: {
			supported: true,
			open(databaseName: string): Promise<SqliteSyncDb> {
				try {
					const id = opfsRoomIdentity(databaseName);
					if (heldLocks.has(id.directory)) {
						throw new OpfsSqliteError(
							"OPFS_LOCK_CONTENTION",
							`OPFS SyncAccessHandle lock already held for ${id.directory}`
						);
					}
					heldLocks.add(id.directory);
					existingDirs.add(id.directory);
					const filePath = join(rootDir, `${id.slug}.sqlite`);
					const raw = new DatabaseSync(filePath);
					raw.exec("PRAGMA foreign_keys = ON");
					raw.exec("PRAGMA journal_mode = PERSIST");
					raw.exec("PRAGMA synchronous = FULL");
					rawDbs.set(id.directory, raw);
					return Promise.resolve(wrapDb(id.directory, raw));
				} catch (error) {
					return Promise.reject(error);
				}
			},
			exists(databaseName: string): Promise<boolean> {
				const id = opfsRoomIdentity(databaseName);
				return Promise.resolve(existingDirs.has(id.directory));
			},
		},
	};
}
