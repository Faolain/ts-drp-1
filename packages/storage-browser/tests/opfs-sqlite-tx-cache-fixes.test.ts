import { decodeCanonical, encodeCanonical, hashDomain } from "@ts-drp/canonical";
import type { DurableIssueCommit } from "@ts-drp/issuance-store";
import {
	durableIssuancePruningMaintenanceForStore,
	durableIssuanceSequenceBlocksForStore,
} from "@ts-drp/issuance-store/maintenance";
import {
	type AheRetirementControlRead,
	aheRetirementGenerationIdentity,
	type AheRetirementPreparation,
	digestBlob,
	encodeGenerationRecordV1,
	parseGenerationId,
	parseStorageObjectId,
	type StoreResult,
} from "@ts-drp/storage";
import {
	createRoomRetentionProofBook,
	RoomRetentionRefusal,
	type RoomRetentionSelection,
} from "@ts-drp/storage/room-head";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it, vi } from "vitest";

import { createCreatorAuthenticatedNativeFuture } from "../../node/src/internal/creator-adoption-intent.js";
import { createOpfsBrowserRoomAheDurableStore } from "../src/opfs-sqlite/ahe-store.js";
import {
	OpfsSqliteError,
	setOpfsSqliteTestEngineForTests,
	type SqliteSyncDb,
	type SqlParamValue,
	type SqlRow,
} from "../src/opfs-sqlite/engine.js";
import { createOpfsBrowserRoomDurableIssuanceStore } from "../src/opfs-sqlite/issuance-store.js";
import { createOpfsBrowserRoomLiveJournalStore } from "../src/opfs-sqlite/live-journal-store.js";
import {
	acquireOpfsRoomSession,
	OPFS_ROOM_TABLES,
	type OpfsJournalCoordinatorParticipant,
	prepareOpfsBrowserRoomDatabase,
} from "../src/opfs-sqlite/room-database.js";
import {
	acquireOpfsSigningRetirementObservation,
	prepareOpfsSigningRetentionSection,
} from "../src/opfs-sqlite/signing-store.js";

// The room's one-commit save calls the journal's participant; this test calls it without an issuance store.
const coordinated = vi.hoisted(() => ({ journal: undefined as unknown }));
vi.mock(import("../src/opfs-sqlite/room-database.js"), async (importOriginal) => {
	const original = await importOriginal();
	return {
		...original,
		registerOpfsJournalCoordinatorParticipant: (store, participant): void => {
			coordinated.journal = participant;
			original.registerOpfsJournalCoordinatorParticipant(store, participant);
		},
	};
});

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

	it("saves a coordinated batch whose journal is past the image's limits, and omits only the image", async () => {
		const rootDir = mkdtempSync(join(tmpdir(), "opfs-image-limit-"));
		tempDirs.push(rootDir);
		setOpfsSqliteTestEngineForTests(createTestOpfsSqliteEngine(rootDir).engine);
		const databaseName = "opfs-image-limit-room";
		await prepareOpfsBrowserRoomDatabase({ databaseName });
		const store = await createOpfsBrowserRoomLiveJournalStore({ databaseName });
		const session = await acquireOpfsRoomSession(databaseName);
		try {
			const archived = JSON.parse(
				readFileSync(new URL("../../../tests/fixtures/phase-3a1b-p4/material.json", import.meta.url), "utf8")
			) as { anchorHex: string; objectId: string; parametersHex: string; signatureHex: string };
			const fromHex = (hex: string): Uint8Array => Uint8Array.from(Buffer.from(hex, "hex"));
			const anchor = fromHex(archived.anchorHex);
			expect(
				await store.installGenesis({
					objectId: archived.objectId,
					exactCanonicalAnchorPreimageBytes: anchor,
					detachedAnchorSignature: fromHex(archived.signatureHex),
					exactCanonicalParametersCarrierBytes: fromHex(archived.parametersHex),
				})
			).toMatchObject({ ok: true });
			const { epoch } = decodeCanonical(anchor) as { epoch: number };
			const scope = {
				objectId: archived.objectId,
				epoch,
				anchorDigest: Buffer.from(hashDomain("ts-drp/epoch-anchor/v3", anchor)).toString("hex"),
			};
			const journal = coordinated.journal as OpfsJournalCoordinatorParticipant;
			const append = (
				authorSequence: number,
				image: Partial<Parameters<OpfsJournalCoordinatorParticipant["appendInTx"]>[1]>
			): ReturnType<OpfsJournalCoordinatorParticipant["appendInTx"]> =>
				session.runWriteSync(["journal"], (db) =>
					journal.appendInTx(db, {
						scope,
						rows: [{ author: "author", authorSequence, vertexDigest: String(authorSequence).repeat(64) }],
						...image,
					})
				);
			const first = append(1, { includeNativeImage: true });
			expect(first.journalNativeImage?.imageDigest).toMatch(/^[a-f0-9]{64}$/u);
			session.runWriteSync(["journal"], (db) => {
				db.prepare(
					`UPDATE ${OPFS_ROOM_TABLES.journal.acceptedEntries} SET source_kind = 'received', received_preimage = zeroblob(3000000), received_signature = zeroblob(64), local_author = NULL, local_author_sequence = NULL WHERE local_author_sequence = 1`
				).run();
			});
			const second = append(2, { includeNativeImage: true });
			expect(second.journalRows).toEqual([{ journalSequence: 1, vertexDigest: "2".repeat(64) }]);
			expect(second.journalNativeImage).toBeUndefined();
			// A caller that names the image it expects still gets the refusal, and its row is not saved.
			expect(() => append(3, { expectedNativeImage: first.journalNativeImage, includeNativeImage: true })).toThrow(
				"retirement-fenced"
			);
			expect(append(4, {}).journalRows).toEqual([{ journalSequence: 2, vertexDigest: "4".repeat(64) }]);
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

	it("inspectSequenceBlockState returns owedRange: null while active reservation is live in memory, and owedRange when reopened without active reservation", async () => {
		const rootDir = mkdtempSync(join(tmpdir(), "opfs-sb-owed-"));
		tempDirs.push(rootDir);
		const testEngine = createTestOpfsSqliteEngine(rootDir);
		setOpfsSqliteTestEngineForTests(testEngine.engine);

		const dbName = "opfs-sb-owed-room";
		const scope = Object.freeze({ objectId: "room:sb-owed", author: "author:sb-owed" });
		await prepareOpfsBrowserRoomDatabase({ databaseName: dbName });
		const store = await createOpfsBrowserRoomDurableIssuanceStore({ databaseName: dbName });
		const sb = durableIssuanceSequenceBlocksForStore(store);
		if (sb === undefined) throw new Error("expected OPFS sequence-block capability");

		const makeCommit = (authorSequence: number): DurableIssueCommit => {
			const envelope = {
				canonicalPreimageBytes: encodeCanonical({
					author: scope.author,
					authorSequence,
					epoch: 0,
					kind: "drp-vertex",
					objectId: scope.objectId,
					protocolMajor: 3,
				}),
				digest: new Uint8Array(32).fill((authorSequence + 1) & 0xff),
				signature: new Uint8Array(64).fill((authorSequence + 2) & 0xff),
			};
			return {
				authorSequence,
				envelope,
				issuedRecord: { authorSequence, envelope, scope },
				outboxEntry: { authorSequence, envelope, scope },
			};
		};

		try {
			const block = await sb.reserveBlock({ scope, blockSize: 16, maxRowBytes: 4_096 });
			expect(block.from).toBe(0);
			expect(block.to).toBe(16);

			// Sign 2 rows in memory without flushing all 16 slots -> issuedThrough (0) < lineage.next (16),
			// while mem !== undefined! inspectSequenceBlockState MUST report owedRange: null.
			const c0 = await sb.signFromBlock({ scope, buildAndSign: (seq) => Promise.resolve(makeCommit(seq)) });
			const c1 = await sb.signFromBlock({ scope, buildAndSign: (seq) => Promise.resolve(makeCommit(seq)) });
			await sb.flushIssued({ scope, commits: [c0, c1], publishState: "published" });

			const liveState = await sb.inspectSequenceBlockState(scope);
			expect(liveState.activeReservation).not.toBeNull();
			expect(liveState.issuedThrough).toBe(2);
			expect(liveState.lineage.next).toBe(16);
			expect(liveState.owedRange).toBeNull();
		} finally {
			await store.close();
		}

		// Reopen fresh instance (no in-memory activeReservation): NOW owedRange MUST be [2, 16)!
		const reopened = await createOpfsBrowserRoomDurableIssuanceStore({ databaseName: dbName });
		const reopenedSb = durableIssuanceSequenceBlocksForStore(reopened);
		if (reopenedSb === undefined) throw new Error("expected reopened OPFS sequence-block capability");
		try {
			const reopenedState = await reopenedSb.inspectSequenceBlockState(scope);
			expect(reopenedState.activeReservation).toBeNull();
			expect(reopenedState.owedRange).toEqual({ from: 2, to: 16 });
		} finally {
			await reopened.close();
		}
	});

	it.each([
		{ name: "bytes", blockSize: 64, maxRowBytes: 16_112, otherAuthors: 0, tooLarge: 1, fits: 0 },
		{ name: "rows", blockSize: 50, maxRowBytes: 256, otherAuthors: 7, tooLarge: 2, fits: 1 },
	])(
		"accounts for abandoned slots and the gap exactly once at the $name limit",
		async ({ blockSize, maxRowBytes, otherAuthors, tooLarge, fits }) => {
			const rootDir = mkdtempSync(join(tmpdir(), "opfs-sb-capacity-"));
			tempDirs.push(rootDir);
			setOpfsSqliteTestEngineForTests(createTestOpfsSqliteEngine(rootDir).engine);
			const databaseName = "opfs-sb-capacity-room";
			const scope = { objectId: "room:capacity", author: "writer" };
			await prepareOpfsBrowserRoomDatabase({ databaseName });
			let store = await createOpfsBrowserRoomDurableIssuanceStore({ databaseName });
			try {
				const sb = durableIssuanceSequenceBlocksForStore(store);
				if (sb === undefined) throw new Error("missing sequence blocks");
				// Byte case: 64 * (16,112 + 256) + 1,024 leaves just 64 bytes.
				// Row case: 7 * (1 + 128 + 2) + (1 + 100 + 2) leaves four rows.
				for (let i = 0; i < otherAuthors; i++) {
					await sb.reserveBlock({ scope: { ...scope, author: "peer-" + i }, blockSize: 64, maxRowBytes });
				}
				await sb.reserveBlock({ scope, blockSize, maxRowBytes });
				// One slot on a new author would also need a new lineage row.
				await expect(
					sb.reserveBlock({ scope: { ...scope, author: "extra" }, blockSize: 1, maxRowBytes })
				).rejects.toMatchObject({ retryClass: "resource-exhausted" });
			} finally {
				await store.close();
			}
			store = await createOpfsBrowserRoomDurableIssuanceStore({ databaseName });
			try {
				const sb = durableIssuanceSequenceBlocksForStore(store);
				if (sb === undefined) throw new Error("missing sequence blocks");
				const closeGap = (nextBlockSize: number): ReturnType<typeof sb.issueGapAndReserve> =>
					sb.issueGapAndReserve({
						scope,
						nextBlockSize,
						maxRowBytes,
						buildAndSignGap: ({ authorSequence, from, to }) => {
							const envelope = {
								canonicalPreimageBytes: encodeCanonical({
									...scope,
									authorSequence,
									epoch: 0,
									kind: "drp-vertex",
									protocolMajor: 3,
									operation: { action: "$drp.author-gap.v1", from, to, version: 1 },
								}),
								digest: new Uint8Array(32),
								signature: new Uint8Array(64),
							};
							const row = { authorSequence, envelope, scope };
							return { authorSequence, envelope, issuedRecord: row, outboxEntry: row };
						},
					});
				await expect(closeGap(tooLarge)).rejects.toMatchObject({ retryClass: "resource-exhausted" });
				expect((await sb.inspectSequenceBlockState(scope)).owedRange).toEqual({ from: 0, to: blockSize });
				const result = await closeGap(fits);
				expect(result.gapCommit.authorSequence).toBe(blockSize);
				expect((await sb.inspectSequenceBlockState(scope)).abandonedRanges).toEqual([
					{ from: 0, to: blockSize, gapSequence: blockSize },
				]);
			} finally {
				await store.close();
			}
		}
	);

	it("pruneAuthenticatedSettledPrefix deletes settled rows from issuance_sequence_block_gaps and reclaims pre-charge capacity", async () => {
		const rootDir = mkdtempSync(join(tmpdir(), "opfs-sb-prune-gaps-"));
		tempDirs.push(rootDir);
		const testEngine = createTestOpfsSqliteEngine(rootDir);
		setOpfsSqliteTestEngineForTests(testEngine.engine);

		const dbName = "opfs-sb-prune-gaps-room";
		const scope = Object.freeze({ objectId: "room:sb-prune-gaps", author: "author:sb-prune-gaps" });
		await prepareOpfsBrowserRoomDatabase({ databaseName: dbName });

		const makeCommit = (authorSequence: number): DurableIssueCommit => {
			const envelope = {
				canonicalPreimageBytes: encodeCanonical({
					author: scope.author,
					authorSequence,
					epoch: 0,
					kind: "drp-vertex",
					objectId: scope.objectId,
					protocolMajor: 3,
				}),
				digest: new Uint8Array(32).fill((authorSequence + 11) & 0xff),
				signature: new Uint8Array(64).fill((authorSequence + 22) & 0xff),
			};
			return {
				authorSequence,
				envelope,
				issuedRecord: { authorSequence, envelope, scope },
				outboxEntry: { authorSequence, envelope, scope },
			};
		};

		// 1. Reserve [0, 8), flush slot 0, then close to simulate a crash leaving owed [1, 8).
		const store1 = await createOpfsBrowserRoomDurableIssuanceStore({ databaseName: dbName });
		try {
			const sb1 = durableIssuanceSequenceBlocksForStore(store1);
			if (sb1 === undefined) throw new Error("expected sb1");
			await sb1.reserveBlock({ scope, blockSize: 8, maxRowBytes: 4_096 });
			const c0 = await sb1.signFromBlock({ scope, buildAndSign: (seq) => Promise.resolve(makeCommit(seq)) });
			await sb1.flushIssued({ scope, commits: [c0], publishState: "published" });
		} finally {
			await store1.close();
		}

		// 2. Reopen, issue gap at slot 8 covering [1, 8) and reserve [9, 17).
		const store2 = await createOpfsBrowserRoomDurableIssuanceStore({ databaseName: dbName });
		try {
			const sb2 = durableIssuanceSequenceBlocksForStore(store2);
			const maintenance = durableIssuancePruningMaintenanceForStore(store2);
			if (sb2 === undefined || maintenance === undefined) throw new Error("expected sb2 + maintenance");
			const beforeGap = await sb2.inspectSequenceBlockState(scope);
			expect(beforeGap.owedRange).toEqual({ from: 1, to: 8 });
			const gapRes = await sb2.issueGapAndReserve({
				scope,
				nextBlockSize: 8,
				maxRowBytes: 4_096,
				buildAndSignGap: ({ authorSequence }) => Promise.resolve(makeCommit(authorSequence)),
			});
			expect(gapRes.gapCommit.authorSequence).toBe(8);
			await store2.compareAndMarkOutboxPublished({
				scope,
				authorSequence: 8,
				digest: gapRes.gapCommit.envelope.digest,
			});

			const afterGap = await sb2.inspectSequenceBlockState(scope);
			expect(afterGap.abandonedRanges).toEqual([{ from: 1, to: 8, gapSequence: 8 }]);

			// Prune through sequence 7 (gap_to = 8 <= 7 + 1 = 8) -> MUST delete the settled gap row!
			const pruningState = await maintenance.inspectPruningState(scope);
			await maintenance.pruneAuthenticatedSettledPrefix({
				closedEpoch: 0,
				commitQcRef: { byteLength: 64, digest: "c".repeat(64) },
				expectedLineage: pruningState.lineage,
				expectedPrunedThroughAuthorSequence: pruningState.prunedThroughAuthorSequence,
				scope,
				snapshotManifestDigest: "d".repeat(64),
				throughAuthorSequence: 7,
			});

			const afterPrune = await sb2.inspectSequenceBlockState(scope);
			expect(afterPrune.abandonedRanges).toEqual([]);
		} finally {
			await store2.close();
		}
	});

	// A creator's page can stop between nominating the next checkpoint and publishing it. Its next open nominates the
	// same generation again: refused with GENERATION_EXISTS, the creator could never open its room again.
	it.each(["new", "already complete"] as const)(
		"publishes a generation (%s) that was nominated before the store was reopened",
		async (candidate) => {
			const rootDir = mkdtempSync(join(tmpdir(), "opfs-nominee-"));
			tempDirs.push(rootDir);
			setOpfsSqliteTestEngineForTests(createTestOpfsSqliteEngine(rootDir).engine);
			const databaseName = "opfs-nominee-room";
			await prepareOpfsBrowserRoomDatabase({ databaseName });
			let store = await createOpfsBrowserRoomAheDurableStore({ databaseName });
			try {
				const objectId = must(parseStorageObjectId(`nominee:${"a".repeat(32)}`));
				const currentId = must(parseGenerationId("a".repeat(64)));
				const nextId = must(parseGenerationId("b".repeat(64)));
				const bytes = Uint8Array.of(17);
				const ref = { digest: must(digestBlob(bytes)), byteLength: bytes.length };
				const control = async (): Promise<AheRetirementControlRead> => {
					if (store.acquireRetirementControl === undefined) throw new Error("retirement control is unavailable");
					return must(await store.acquireRetirementControl(objectId));
				};
				const absent = { kind: "none" as const, objectId };
				must(
					await store.beginGeneration({ objectId, generationId: currentId, baseExpectedHead: absent, closure: [ref] })
				);
				must(await store.putCachedBlob({ objectId, generationId: currentId, digest: ref.digest, bytes }));
				must(await store.promoteReference({ objectId, generationId: currentId, digest: ref.digest }));
				must(await store.completeGeneration({ objectId, generationId: currentId }));
				const head = must(await store.swapHead({ objectId, generationId: currentId, expectedHead: absent })).head;
				if (candidate === "already complete") {
					must(await store.beginGeneration({ objectId, generationId: nextId, baseExpectedHead: head, closure: [ref] }));
					must(await store.promoteReference({ objectId, generationId: nextId, digest: ref.digest }));
					must(await store.completeGeneration({ objectId, generationId: nextId }));
				}
				const rows = must(await store.readGenerationPage({ objectId, limit: 7 })).generations;
				const recordDigests = rows.map((row) => must(digestBlob(encodeGenerationRecordV1(row))));
				const preparation: AheRetirementPreparation = {
					head,
					floorEpoch: 0,
					floorAnchor: "c".repeat(64),
					decisionDigest: "d".repeat(64),
					sourceProofDigest: "e".repeat(64),
					generationRecordDigests: recordDigests,
					snapshotScopes: [],
					protectedIndices: [],
					retireIndices: [],
					domains: [[255, new Uint8Array(32), new Uint8Array(32), 0, new Uint8Array(32), new Uint8Array(32), 0]],
				};
				must(
					await (
						await control()
					).prepareBound({
						preparation,
						generations: {
							recordDigests,
							identities: rows.map((row) => ({
								generationId: row.generationId,
								identityDigest: aheRetirementGenerationIdentity(row),
							})),
							protectedIndices: rows.map((_, index) => index),
							retireIndices: [],
						},
					})
				);
				must(
					await (
						await control()
					).commitPrepared({
						decisionDigest: preparation.decisionDigest,
						sourceProofDigest: preparation.sourceProofDigest,
					})
				);
				const existing = rows.find((row) => row.generationId === nextId);
				const nominate = (): ReturnType<typeof createCreatorAuthenticatedNativeFuture> =>
					createCreatorAuthenticatedNativeFuture({
						owner: Object.freeze({}),
						store,
						successorTrust: {
							objectId,
							profileId: "creator-trusted-settlement-v1",
							currentEpoch: 1,
							currentAnchorDigest: "f".repeat(64),
							genesisAnchorDigest: "c".repeat(64),
						},
						currentHead: head,
						generationId: nextId,
						acceptedClosure: [ref],
						newBlobs: [],
						...(existing === undefined ? {} : { existingCompleteGeneration: existing }),
					});
				must(await (await control()).stageNominatedFutureGeneration(nominate()));

				await store.close();
				store = await createOpfsBrowserRoomAheDurableStore({ databaseName });
				const again = nominate();
				expect(await (await control()).stageNominatedFutureGeneration(again)).toMatchObject({ ok: true });
				expect(must(await (await control()).publishNominatedFutureGeneration(again)).nominee).toBeNull();
				expect(must(await store.readHead(objectId))).toMatchObject({
					generationId: nextId,
					revision: head.revision + 1,
				});
			} finally {
				await store.close();
			}
		}
	);
});

function must<T>(result: StoreResult<T>): T {
	if (!result.ok) throw new Error(result.reason);
	return result.value;
}
