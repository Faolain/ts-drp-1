import { encodeCanonical } from "@ts-drp/canonical";
import { durableIssuancePruningMaintenanceForStore } from "@ts-drp/issuance-store/maintenance";
import {
	createRoomRetentionProofBook,
	RoomRetentionRefusal,
	type RoomRetentionSelection,
} from "@ts-drp/storage/room-head";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it, vi } from "vitest";

import {
	OpfsSqliteError,
	setOpfsSqliteTestEngineForTests,
	type SqliteSyncDb,
	type SqlParamValue,
	type SqlRow,
} from "../src/opfs-sqlite/engine.js";
import { createOpfsBrowserRoomDurableIssuanceStore } from "../src/opfs-sqlite/issuance-store.js";
import {
	acquireOpfsRoomSession,
	OPFS_ROOM_TABLES,
	prepareOpfsBrowserRoomDatabase,
} from "../src/opfs-sqlite/room-database.js";
import {
	acquireOpfsSigningRetirementObservation,
	prepareOpfsSigningRetentionSection,
} from "../src/opfs-sqlite/signing-store.js";

function createTestOpfsSqliteEngine(rootDir: string): Readonly<{
	engine: {
		supported: boolean;
		open(databaseName: string): Promise<SqliteSyncDb>;
		exists(databaseName: string): Promise<boolean>;
	};
}> {
	const existingDirs = new Set<string>();
	const dbFileFor = (databaseName: string): string =>
		join(rootDir, `${databaseName.replace(/[^a-zA-Z0-9._-]/gu, "_")}.sqlite`);

	const wrapDb = (databaseName: string, raw: DatabaseSync): SqliteSyncDb => {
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
			databaseName,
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
					(raw.prepare("PRAGMA synchronous").get() as { synchronous?: unknown } | undefined)?.synchronous ?? 2
				);
			},
			exec(sql: string): void {
				if (closed) throw new OpfsSqliteError("STORE_CLOSED", "SQLite DB closed");
				raw.exec(sql);
			},
			prepare(sql: string): ReturnType<SqliteSyncDb["prepare"]> {
				return {
					get(...params: readonly SqlParamValue[]): SqlRow | undefined {
						if (closed) throw new OpfsSqliteError("STORE_CLOSED", "SQLite DB closed");
						const row = getStmt(sql).get(...(params as never[]));
						return row === undefined ? undefined : (row as SqlRow);
					},
					all(...params: readonly SqlParamValue[]): SqlRow[] {
						if (closed) throw new OpfsSqliteError("STORE_CLOSED", "SQLite DB closed");
						return getStmt(sql).all(...(params as never[])) as SqlRow[];
					},
					run(...params: readonly SqlParamValue[]): Readonly<{ changes: number }> {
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
				raw.close();
			},
		};
	};

	return Object.freeze({
		engine: {
			supported: true,
			open: (databaseName: string): Promise<SqliteSyncDb> => {
				existingDirs.add(databaseName);
				const raw = new DatabaseSync(dbFileFor(databaseName));
				raw.exec("PRAGMA foreign_keys = ON;");
				raw.exec("PRAGMA journal_mode = PERSIST;");
				raw.exec("PRAGMA synchronous = FULL;");
				return Promise.resolve(wrapDb(databaseName, raw));
			},
			exists: (databaseName: string): Promise<boolean> => Promise.resolve(existingDirs.has(databaseName)),
		},
	});
}

describe("OPFS SQLite transaction cache bypass, external tx commit callbacks, and signing error preservation", () => {
	const tempDirs: string[] = [];

	afterEach(() => {
		setOpfsSqliteTestEngineForTests(undefined);
		while (tempDirs.length > 0) {
			const dir = tempDirs.pop();
			if (dir !== undefined) rmSync(dir, { recursive: true, force: true });
		}
	});

	it("bypasses getCachedSettlementPlan and getCachedRecoveryCensus inside active SQLite write transactions (Bug 6)", async () => {
		const rootDir = mkdtempSync(join(tmpdir(), "opfs-tx-cache-"));
		tempDirs.push(rootDir);
		const testEngine = createTestOpfsSqliteEngine(rootDir);
		setOpfsSqliteTestEngineForTests(testEngine.engine);

		const dbName = "opfs-tx-cache-room";
		const scope = Object.freeze({ objectId: "room:tx-cache", author: "author:tx-cache" });
		await prepareOpfsBrowserRoomDatabase({ databaseName: dbName });
		const store = await createOpfsBrowserRoomDurableIssuanceStore({ databaseName: dbName });
		const session = await acquireOpfsRoomSession(dbName);
		const maintenance = durableIssuancePruningMaintenanceForStore(store);
		if (maintenance?.readBoundedRecoveryCensus === undefined) {
			throw new Error("expected durable issuance maintenance capability");
		}
		const readBoundedRecoveryCensus = maintenance.readBoundedRecoveryCensus;

		try {
			// Seed an issued record so the lineage exists, then write settlement plan revision 0
			// and populate both settlementPlanCache and recoveryCensusCache.
			await store.transactIssue(scope, (authorSequence) => {
				const envelope = {
					canonicalPreimageBytes: encodeCanonical({
						author: scope.author,
						authorSequence,
						epoch: 0,
						kind: "drp-vertex",
						objectId: scope.objectId,
						protocolMajor: 3,
					}),
					digest: new Uint8Array(32).fill(authorSequence + 1),
					signature: new Uint8Array(64).fill(authorSequence + 2),
				};
				return Promise.resolve({
					authorSequence,
					envelope,
					issuedRecord: { authorSequence, envelope, scope },
					outboxEntry: { authorSequence, envelope, scope },
				});
			});
			await store.transactWriteSettlementPlan({
				expectedRevision: null,
				plan: {
					scope,
					revision: 0,
					fenceSequence: 1,
					entries: [],
				},
				scope,
			});
			const cachedPlanBeforeTx = await store.readSettlementPlan(scope);
			expect(cachedPlanBeforeTx?.revision).toBe(0);
			const cachedCensusBeforeTx = await readBoundedRecoveryCensus({
				limits: { maxBytes: 1_048_576, maxRows: 1024 },
				objectId: scope.objectId,
			});
			expect(cachedCensusBeforeTx.rows.plans).toHaveLength(1);
			expect(cachedCensusBeforeTx.rows.plans[0]?.revision).toBe(0);

			// Open an active SQLite write transaction and mutate the settlement plan row directly in SQLite
			// WITHOUT committing (ownerRevision("issuance") has NOT bumped).
			session.beginExternalTransaction();
			try {
				expect(session.inTransaction).toBe(true);
				const t = OPFS_ROOM_TABLES.issuance;
				session.db
					.prepare(
						`UPDATE ${t.settlementPlans} SET revision = ?, fence_sequence = ? WHERE object_id = ? AND author = ?`
					)
					.run(1, 2, scope.objectId, scope.author);

				// readSettlementPlan and readBoundedRecoveryCensus (which passes getCachedSettlementPlan into
				// readRetirementRowsInTx) MUST bypass pre-transaction caches and observe live revision 1.
				const livePlan = await store.readSettlementPlan(scope);
				expect(livePlan?.revision).toBe(1);
				expect(livePlan?.fenceSequence).toBe(2);

				const liveCensus = await readBoundedRecoveryCensus({
					limits: { maxBytes: 1_048_576, maxRows: 1024 },
					objectId: scope.objectId,
				});
				expect(liveCensus.rows.plans).toHaveLength(1);
				expect(liveCensus.rows.plans[0]?.revision).toBe(1);
				expect(liveCensus.rows.plans[0]?.fenceSequence).toBe(2);
			} finally {
				session.rollbackExternalTransaction();
			}

			// After rollback, committed state is still revision 0.
			const afterRollbackPlan = await store.readSettlementPlan(scope);
			expect(afterRollbackPlan?.revision).toBe(0);
		} finally {
			session.releaseRef();
			await store.close();
		}
	});

	it("fires pending commit callbacks on commitExternalTransaction and discards them on rollbackExternalTransaction (Bug 6)", async () => {
		const rootDir = mkdtempSync(join(tmpdir(), "opfs-ext-tx-"));
		tempDirs.push(rootDir);
		const testEngine = createTestOpfsSqliteEngine(rootDir);
		setOpfsSqliteTestEngineForTests(testEngine.engine);

		const dbName = "opfs-ext-tx-room";
		await prepareOpfsBrowserRoomDatabase({ databaseName: dbName });
		const session = await acquireOpfsRoomSession(dbName);
		try {
			const rolledBackCallback = vi.fn();
			session.beginExternalTransaction();
			session.onWriteCommit(rolledBackCallback);
			session.rollbackExternalTransaction();
			expect(rolledBackCallback).not.toHaveBeenCalled();

			// A later unrelated write commit must NOT trigger callbacks from the rolled-back external tx.
			session.runWriteSync(["issuance"], () => undefined);
			expect(rolledBackCallback).not.toHaveBeenCalled();

			const committedCallback = vi.fn();
			session.beginExternalTransaction();
			session.onWriteCommit(committedCallback);
			expect(committedCallback).not.toHaveBeenCalled();
			session.commitExternalTransaction(["issuance"]);
			expect(committedCallback).toHaveBeenCalledTimes(1);

			// Subsequent commits must not re-fire already drained callbacks.
			session.runWriteSync(["issuance"], () => undefined);
			expect(committedCallback).toHaveBeenCalledTimes(1);
		} finally {
			session.releaseRef();
		}
	});

	it("preserves RoomRetentionRefusal when loadOpfsSigningImage throws in prepareOpfsSigningRetentionSection (Bug 8)", async () => {
		const rootDir = mkdtempSync(join(tmpdir(), "opfs-signing-err-"));
		tempDirs.push(rootDir);
		const testEngine = createTestOpfsSqliteEngine(rootDir);
		setOpfsSqliteTestEngineForTests(testEngine.engine);

		const dbName = "opfs-signing-err-room";
		const objectId = "room:signing-err";
		await prepareOpfsBrowserRoomDatabase({ databaseName: dbName });
		const session = await acquireOpfsRoomSession(dbName);
		try {
			const incarnation = session.readIncarnation();
			// Inject a corrupt signing row whose payload objectId does not match the addressed table key,
			// causing loadOpfsSigningImage to throw INVALID_SIGNING_ADDRESS.
			const t = OPFS_ROOM_TABLES.signing;
			session.runWriteSync(["signing"], (db) => {
				db.prepare(`INSERT INTO ${t.rows}(family, object_id, epoch, row_key, value) VALUES (?, ?, ?, ?, ?)`).run(
					"signerState",
					objectId,
					0,
					encodeCanonical([objectId, 0, "signer-1"]),
					encodeCanonical({ objectId: "wrong-object-id", epoch: 0, signerId: "signer-1" })
				);
			});

			const selection = Object.freeze({
				version: 1 as const,
				objectId,
				stableEpoch: 2,
				throughEpoch: 1,
				snapshot: { digests: [] },
				journal: { throughSequence: null },
				signing: { evidence: [], summaries: [] },
				ahe: { epochs: [] },
				issuance: { scopes: [] },
				survivors: { epochs: [] },
				controls: {
					snapshot: "0".repeat(64),
					journal: "0".repeat(64),
					signing: "0".repeat(64),
					ahe: "0".repeat(64),
					issuance: "0".repeat(64),
				},
			}) as unknown as RoomRetentionSelection;

			// Must reject with RoomRetentionRefusal("RETENTION_CORRUPT", "signing:image") — never masked by TypeError.
			let caught: unknown;
			try {
				await prepareOpfsSigningRetentionSection({
					db: session.db,
					incarnation,
					selection,
					book: createRoomRetentionProofBook(),
				});
			} catch (error) {
				caught = error;
			}
			expect(caught).toBeInstanceOf(RoomRetentionRefusal);
			expect((caught as RoomRetentionRefusal).code).toBe("RETENTION_CORRUPT");
			expect((caught as RoomRetentionRefusal).detail).toBe("signing:image");

			// Also verify FULL errors map to RETENTION_CAPACITY without being masked.
			const fullDb: SqliteSyncDb = {
				...session.db,
				prepare: (sql: string) => {
					if (sql.includes(t.rows)) {
						return {
							get: (): SqlRow | undefined => {
								throw new Error("SIGNING_IMAGE_COUNT_FULL");
							},
							all: (): SqlRow[] => {
								throw new Error("SIGNING_IMAGE_COUNT_FULL");
							},
							run: (): Readonly<{ changes: number }> => {
								throw new Error("SIGNING_IMAGE_COUNT_FULL");
							},
							iterate: (): IterableIterator<SqlRow> => {
								throw new Error("SIGNING_IMAGE_COUNT_FULL");
							},
							finalize: (): void => undefined,
						};
					}
					return session.db.prepare(sql);
				},
			};
			let caughtFull: unknown;
			try {
				await prepareOpfsSigningRetentionSection({
					db: fullDb,
					incarnation,
					selection,
					book: createRoomRetentionProofBook(),
				});
			} catch (error) {
				caughtFull = error;
			}
			expect(caughtFull).toBeInstanceOf(RoomRetentionRefusal);
			expect((caughtFull as RoomRetentionRefusal).code).toBe("RETENTION_CAPACITY");
			expect((caughtFull as RoomRetentionRefusal).detail).toBe("signing:image");
		} finally {
			session.releaseRef();
		}
	});

	it("releases reservation and preserves error when reservation check rejects in acquireOpfsSigningRetirementObservation", async () => {
		const rootDir = mkdtempSync(join(tmpdir(), "opfs-signing-obs-"));
		tempDirs.push(rootDir);
		const testEngine = createTestOpfsSqliteEngine(rootDir);
		setOpfsSqliteTestEngineForTests(testEngine.engine);

		const dbName = "opfs-signing-obs-room";
		await prepareOpfsBrowserRoomDatabase({ databaseName: dbName });
		const session = await acquireOpfsRoomSession(dbName);
		try {
			const incarnation = session.readIncarnation();
			const release = vi.fn((): Promise<void> => Promise.resolve());
			const checkError = new Error("NATIVE_READ_RESERVATION_STALE");
			await expect(
				acquireOpfsSigningRetirementObservation(
					session,
					incarnation,
					{ objectId: "room:signing-obs" },
					true,
					undefined,
					undefined,
					() =>
						Promise.resolve({
							check: (): Promise<void> => Promise.reject(checkError),
							release,
						})
				)
			).rejects.toBe(checkError);
			expect(release).toHaveBeenCalledTimes(1);
		} finally {
			session.releaseRef();
		}
	});
});
