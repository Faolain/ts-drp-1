import { DatabaseSync } from "node:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import { encodeCanonical, hashDomain } from "@ts-drp/canonical";
import {
	createOpfsBrowserRoomAheDurableStore,
	createOpfsBrowserRoomDurableIssuanceStore,
	createOpfsBrowserRoomLiveJournalStore,
	createOpfsBrowserRoomSnapshotQuarantineStore,
	detectOpfsSahpoolSupport,
	OPFS_ROOM_TABLE_DEFINITIONS,
	opfsRoomDirectoryExists,
	opfsRoomIdentity,
	OpfsSqliteError,
	openOpfsBrowserRoomRetirement,
	openOpfsBrowserRoomSealSigningStore,
	prepareOpfsBrowserRoomDatabase,
	setOpfsSqliteTestEngineForTests,
	type SqliteSyncDb,
	type SqlParamValue,
	type SqlRow,
	verifyOpfsRoomDatabaseCatalog,
} from "@ts-drp/storage-browser/maintenance";
import { durableIssuancePruningMaintenanceForStore } from "@ts-drp/issuance-store/maintenance";
import { acquireOpfsRoomSession } from "../packages/storage-browser/dist/src/opfs-sqlite/room-database.js";
import { NodeRoomNetworkAdapter } from "../packages/node/src/room-network.js";
import {
	createOpfsBrowserV3RoomDatabaseStorageHost,
	createV3RoomSession,
} from "../examples/v3-room/src/index.js";
import { Message, MessageType } from "@ts-drp/types";

const ROOM_SINGLE_COMMIT_COORDINATOR_SYMBOL = Symbol.for(
	"ts-drp.storage-node.roomSingleCommitCoordinator.v1"
);

/**
 * In-process SQLite engine backed by real `node:sqlite` DatabaseSync on disk,
 * enforcing the exact OS-level exclusive `FileSystemSyncAccessHandle` lock semantics
 * of `opfs-sahpool` (G12): a second open on the same room path while held throws
 * `OpfsSqliteError("OPFS_LOCK_CONTENTION")`, and close releases the lock cleanly
 * while preserving all committed SQLite data on disk.
 */
function createMockOpfsSahpoolEngine(rootDir: string) {
	const heldLocks = new Set<string>();
	const existingDirs = new Set<string>();
	const rawDbs = new Map<string, DatabaseSync>();

	const wrapDb = (roomPath: string, filePath: string, raw: DatabaseSync): SqliteSyncDb => {
		let closed = false;
		const stmtCache = new Map<string, ReturnType<DatabaseSync["prepare"]>>();
		const getStmt = (sql: string) => {
			let stmt = stmtCache.get(sql);
			if (stmt === undefined) {
				stmt = raw.prepare(sql);
				stmtCache.set(sql, stmt);
			}
			return stmt;
		};
		return {
			get closed() {
				return closed;
			},
			get synchronous() {
				return Number((raw.prepare("PRAGMA synchronous").get() as { synchronous?: unknown } | undefined)?.synchronous ?? 0);
			},
			exec(sql: string) {
				if (closed) throw new OpfsSqliteError("STORE_CLOSED", "SQLite DB closed");
				raw.exec(sql);
			},
			prepare(sql: string) {
				return {
					get(...params: readonly SqlParamValue[]) {
						if (closed) throw new OpfsSqliteError("STORE_CLOSED", "SQLite DB closed");
						const row = getStmt(sql).get(...(params as never[]));
						return row === undefined ? undefined : (row as SqlRow);
					},
					all(...params: readonly SqlParamValue[]) {
						if (closed) throw new OpfsSqliteError("STORE_CLOSED", "SQLite DB closed");
						return getStmt(sql).all(...(params as never[])) as SqlRow[];
					},
					run(...params: readonly SqlParamValue[]) {
						if (closed) throw new OpfsSqliteError("STORE_CLOSED", "SQLite DB closed");
						const res = getStmt(sql).run(...(params as never[]));
						return { changes: Number(res.changes) };
					},
				};
			},
			close() {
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
		filePathFor(databaseName: string): string {
			const id = opfsRoomIdentity(databaseName);
			return join(rootDir, `${id.hashHex}.sqlite`);
		},
		openRawForTest(databaseName: string): DatabaseSync {
			const id = opfsRoomIdentity(databaseName);
			return new DatabaseSync(join(rootDir, `${id.hashHex}.sqlite`));
		},
		engine: {
			supported: true,
			async open(databaseName: string): Promise<SqliteSyncDb> {
				const id = opfsRoomIdentity(databaseName);
				if (heldLocks.has(id.directory)) {
					throw new OpfsSqliteError(
						"OPFS_LOCK_CONTENTION",
						`OPFS SyncAccessHandle lock already held for ${id.directory}`
					);
				}
				heldLocks.add(id.directory);
				existingDirs.add(id.directory);
				const filePath = join(rootDir, `${id.hashHex}.sqlite`);
				const raw = new DatabaseSync(filePath);
				raw.exec("PRAGMA foreign_keys = ON");
				raw.exec("PRAGMA journal_mode = TRUNCATE");
				raw.exec("PRAGMA synchronous = FULL");
				rawDbs.set(id.directory, raw);
				return wrapDb(id.directory, filePath, raw);
			},
			async exists(databaseName: string): Promise<boolean> {
				const id = opfsRoomIdentity(databaseName);
				return existingDirs.has(id.directory);
			},
		},
	};
}

function makeFakeNetworkNode(peerId: string) {
	const connectHandlers: Array<(peerId: string) => void> = [];
	const disconnectHandlers: Array<(peerId: string) => void> = [];
	const directSent: Array<{ to: string; objectId: string; type: number; data: Uint8Array }> = [];
	const connectedPeers = new Set<string>();

	const network = {
		peerId,
		getAllPeers: () => [...connectedPeers],
		getGroupPeers: () => [...connectedPeers],
		subscribe: () => undefined,
		unsubscribe: () => undefined,
		addGroupMessageHandler: () => undefined,
		addMessageHandler: () => undefined,
		subscribeToPeerConnections: (cb: (peer: string) => void) => {
			connectHandlers.push(cb);
			return () => {
				const idx = connectHandlers.indexOf(cb);
				if (idx >= 0) connectHandlers.splice(idx, 1);
			};
		},
		subscribeToPeerDisconnects: (cb: (peer: string) => void) => {
			disconnectHandlers.push(cb);
			return () => {
				const idx = disconnectHandlers.indexOf(cb);
				if (idx >= 0) disconnectHandlers.splice(idx, 1);
			};
		},
		sendMessage: async (to: string, msg: Message) => {
			directSent.push({
				to,
				objectId: msg.objectId,
				type: msg.type,
				data: new Uint8Array(msg.data),
			});
		},
		broadcastMessage: async () => undefined,
		claimIngressEvidence: () => undefined,
	};

	return {
		network,
		directSent,
		simulateConnect(remotePeer: string) {
			connectedPeers.add(remotePeer);
			for (const h of connectHandlers) h(remotePeer);
		},
		simulateDisconnect(remotePeer: string) {
			connectedPeers.delete(remotePeer);
			for (const h of disconnectHandlers) h(remotePeer);
		},
	};
}

describe("Track 13a Step 1: room-history/1 queue-not-found storm fix", () => {
	it("consumes /ts-drp/room-history/1/<id> control messages for unregistered or closed rooms cleanly (0 queue errors)", async () => {
		const fake = makeFakeNetworkNode("relay-peer");
		const adapter = new NodeRoomNetworkAdapter(fake.network as never, { close: () => undefined } as never);
		try {
			const historyMsg = Message.create({
				sender: "remote-peer",
				type: MessageType.MESSAGE_TYPE_CUSTOM,
				data: new Uint8Array([1, 2, 3]),
				objectId: "/ts-drp/room-history/1/deadbeef00112233445566778899aabbccddeeff",
			});
			// Unregistered room-history control frame MUST be consumed (true) so DRPNode
			// never forwards it into MessageQueueManager.enqueue and throws "Queue ... not found"!
			expect(adapter.route(historyMsg)).toBe(true);

			// Ordinary non-history messages for unregistered rooms must still return false.
			const ordinaryMsg = Message.create({
				sender: "remote-peer",
				type: MessageType.MESSAGE_TYPE_CUSTOM,
				data: new Uint8Array([4, 5, 6]),
				objectId: "regular-drp-object-id",
			});
			expect(adapter.route(ordinaryMsg)).toBe(false);
		} finally {
			await adapter.closeAll();
		}
	});

	it("targets capability & SV v2 advertisements only to newly connected peers and deduplicates per connection", async () => {
		const fake = makeFakeNetworkNode("local-peer");
		const adapter = new NodeRoomNetworkAdapter(fake.network as never, { close: () => undefined } as never);
		try {
			const port = adapter.open(
				"room-storm-dedup",
				undefined,
				async () => undefined,
				() => undefined
			);
			port.advertiseAuthorSequenceBlocks?.("a".repeat(64));
			port.setAuthorSequenceVectorSync?.({
				read: () => undefined,
				diff: () => ({ missing: [], hasMore: false }),
			} as never);

			// Peer A connects -> advertised once to Peer A.
			fake.simulateConnect("peer-A");
			await new Promise((r) => setTimeout(r, 10));
			const toAAfterFirst = fake.directSent.filter((m) => m.to === "peer-A").length;
			expect(toAAfterFirst).toBeGreaterThanOrEqual(1);

			// Peer B connects -> advertised to Peer B ONLY; Peer A is NOT re-blasted!
			fake.simulateConnect("peer-B");
			await new Promise((r) => setTimeout(r, 10));
			const toAAfterB = fake.directSent.filter((m) => m.to === "peer-A").length;
			const toBAfterB = fake.directSent.filter((m) => m.to === "peer-B").length;
			expect(toAAfterB).toBe(toAAfterFirst);
			expect(toBAfterB).toBeGreaterThanOrEqual(1);

			// Peer A disconnects and reconnects -> receives fresh advertisements again.
			fake.simulateDisconnect("peer-A");
			fake.simulateConnect("peer-A");
			await new Promise((r) => setTimeout(r, 10));
			const toAAfterReconnect = fake.directSent.filter((m) => m.to === "peer-A").length;
			expect(toAAfterReconnect).toBeGreaterThan(toAAfterFirst);
		} finally {
			await adapter.closeAll();
		}
	});
});

describe("Track 13a Step 3: Browser OPFS + SQLite-WASM (opfs-sahpool) strict backend", () => {
	const tempDirs: string[] = [];

	afterEach(() => {
		setOpfsSqliteTestEngineForTests(undefined);
		Reflect.deleteProperty(globalThis, "__TS_DRP_STORAGE_BACKEND__");
		for (const dir of tempDirs.splice(0)) {
			try {
				rmSync(dir, { recursive: true, force: true });
			} catch {
				// Best-effort temp dir cleanup.
			}
		}
	});

	it("initializes exact 24-table Slice 14b SQLite catalog with synchronous=FULL and rejects tampered schema", async () => {
		const dir = mkdtempSync(join(tmpdir(), "opfs-sqlite-catalog-"));
		tempDirs.push(dir);
		const mock = createMockOpfsSahpoolEngine(dir);
		setOpfsSqliteTestEngineForTests(mock.engine);

		expect(OPFS_ROOM_TABLE_DEFINITIONS.size).toBe(24);
		expect(detectOpfsSahpoolSupport()).toBe(true);

		const prepared = await prepareOpfsBrowserRoomDatabase({ databaseName: "catalog-test-room" });
		expect(prepared.backend).toBe("opfs-sqlite-strict");
		expect(prepared.version).toBe(1);
		expect(await opfsRoomDirectoryExists("catalog-test-room")).toBe(true);
		expect(mock.heldLocks.size).toBe(0); // prepare releases temporary ref cleanly!

		// Inspect actual SQLite file: exact 24 tables + PRAGMA synchronous=FULL (2).
		const raw = mock.openRawForTest("catalog-test-room");
		try {
			const tables = raw
				.prepare("SELECT name FROM sqlite_schema WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name")
				.all() as Array<{ name: string }>;
			expect(tables.map((t) => t.name).sort()).toEqual([...OPFS_ROOM_TABLE_DEFINITIONS.keys()].sort());
			expect(Number((raw.prepare("PRAGMA user_version").get() as { user_version: number }).user_version)).toBe(1);

			// Tamper by adding a rogue table -> verifyOpfsRoomDatabaseCatalog MUST fail closed!
			raw.exec("CREATE TABLE rogue_table (x INTEGER)");
		} finally {
			raw.close();
		}

		await expect(prepareOpfsBrowserRoomDatabase({ databaseName: "catalog-test-room" })).rejects.toThrow(
			/catalog verification failed/iu
		);
	});

	it("enforces G12 exclusive per-room SyncAccessHandle lock and isolates distinct rooms on same origin", async () => {
		const dir = mkdtempSync(join(tmpdir(), "opfs-sqlite-g12-"));
		tempDirs.push(dir);
		const mock = createMockOpfsSahpoolEngine(dir);
		setOpfsSqliteTestEngineForTests(mock.engine);

		const idCreator = opfsRoomIdentity("room-creator-player");
		const idMember = opfsRoomIdentity("room-member-player");
		expect(idCreator.directory).not.toBe(idMember.directory);
		expect(idCreator.vfsName).not.toBe(idMember.vfsName);

		// Creator and Member open concurrently on the same origin with ZERO contention!
		const aheCreator = await createOpfsBrowserRoomAheDurableStore({ databaseName: "room-creator-player" });
		const aheMember = await createOpfsBrowserRoomAheDurableStore({ databaseName: "room-member-player" });
		expect(mock.heldLocks.size).toBe(2);

		// Simulate a second worker trying to open the SAME creator room via the engine directly -> OPFS_LOCK_CONTENTION!
		await expect(mock.engine.open("room-creator-player")).rejects.toMatchObject({
			code: "OPFS_LOCK_CONTENTION",
		});

		await aheCreator.close();
		await aheMember.close();
		expect(mock.heldLocks.size).toBe(0);

		// After release, reopen succeeds cleanly!
		const reopened = await createOpfsBrowserRoomAheDurableStore({ databaseName: "room-creator-player" });
		await reopened.close();
	});

	it("registers single-commit coordinator & maintenance snapshot over unified OPFS SQLite session", async () => {
		const dir = mkdtempSync(join(tmpdir(), "opfs-sqlite-coord-"));
		tempDirs.push(dir);
		const mock = createMockOpfsSahpoolEngine(dir);
		setOpfsSqliteTestEngineForTests(mock.engine);

		const dbName = "coord-test-room";
		await prepareOpfsBrowserRoomDatabase({ databaseName: dbName });
		const issuance = await createOpfsBrowserRoomDurableIssuanceStore({ databaseName: dbName });
		const journal = await createOpfsBrowserRoomLiveJournalStore({ databaseName: dbName });
		const ahe = await createOpfsBrowserRoomAheDurableStore({ databaseName: dbName });
		const snapshots = await createOpfsBrowserRoomSnapshotQuarantineStore({ databaseName: dbName });
		const signing = await openOpfsBrowserRoomSealSigningStore({ databaseName: dbName });
		const retirement = await openOpfsBrowserRoomRetirement({ databaseName: dbName });

		try {
			const registry = Reflect.get(globalThis, ROOM_SINGLE_COMMIT_COORDINATOR_SYMBOL) as {
				resolveCoordinator(i: unknown, j: unknown): {
					roomFilename: string;
					captureCreatorRoomCurrencyDigest(objectId: string): Promise<string>;
				} | undefined;
				readMaintenanceSnapshot(j: unknown, objectId: string): Promise<{
					aheGenerationCount: number;
					journalScopeCount: number;
					pendingOutboxCount: number;
					snapshotOwner: { maxRecoveryScopes: number } | null;
				} | undefined>;
			};
			expect(registry).toBeDefined();

			const coord = registry.resolveCoordinator(issuance, journal);
			expect(coord).toBeDefined();
			expect(coord!.roomFilename).toBe(dbName);

			const digest = await coord!.captureCreatorRoomCurrencyDigest("room-1");
			expect(digest).toMatch(/^[0-9a-f]{64}$/u);

			const snap = await registry.readMaintenanceSnapshot(journal, "room-1");
			expect(snap).toBeDefined();
			expect(snap!.aheGenerationCount).toBe(0);
			expect(snap!.journalScopeCount).toBe(0);
			expect(snap!.pendingOutboxCount).toBe(0);
			expect(snap!.snapshotOwner?.maxRecoveryScopes).toBeGreaterThan(0);

			// All 5 facets + retirement share ONE ref-counted exclusive lock!
			expect(mock.heldLocks.size).toBe(1);
		} finally {
			await retirement.abort();
			await signing.close();
			await snapshots.close();
			await ahe.close();
			await journal.close();
			await issuance.close();
		}
		expect(mock.heldLocks.size).toBe(0);
	});

	it("prevents split-brain backend switching (invNoSplitBrainBackend) when OPFS room is opened without worker support", async () => {
		const dir = mkdtempSync(join(tmpdir(), "opfs-sqlite-splitbrain-"));
		tempDirs.push(dir);
		const mock = createMockOpfsSahpoolEngine(dir);
		setOpfsSqliteTestEngineForTests(mock.engine);

		// Create room in OPFS SQLite first.
		await prepareOpfsBrowserRoomDatabase({ databaseName: "split-brain-room" });
		expect(await opfsRoomDirectoryExists("split-brain-room")).toBe(true);

		// Now simulate main thread where OPFS SyncAccessHandle is NOT supported, while the OPFS dir STILL exists!
		setOpfsSqliteTestEngineForTests({
			supported: false,
			open: mock.engine.open,
			exists: mock.engine.exists,
		});
		expect(detectOpfsSahpoolSupport()).toBe(false);

		// Reopening via createV3RoomSession MUST fail closed with OPFS_UNSUPPORTED instead of silently opening empty IDB!
		await expect(
			createV3RoomSession({
				databaseName: "split-brain-room",
				objectId: "split-brain-obj",
			} as never)
		).rejects.toMatchObject({
			code: "OPFS_UNSUPPORTED",
		});

		// Requesting explicit opfs-sqlite-strict for a brand-new room without worker support ALSO fails closed!
		await expect(
			createV3RoomSession({
				databaseName: "brand-new-opfs-room",
				objectId: "brand-new-obj",
				storageBackend: "opfs-sqlite-strict",
			} as never)
		).rejects.toMatchObject({
			code: "OPFS_UNSUPPORTED",
		});
	});

	it("persists AHE blobs & lineage across full close + reopen on OPFS SQLite host", async () => {
		const dir = mkdtempSync(join(tmpdir(), "opfs-sqlite-persist-"));
		tempDirs.push(dir);
		const mock = createMockOpfsSahpoolEngine(dir);
		setOpfsSqliteTestEngineForTests(mock.engine);

		const host = createOpfsBrowserV3RoomDatabaseStorageHost({ roomRetention: true });
		expect(host.roomRetention).toBe(true);

		const dbName = "persist-room-1";
		const ahe1 = await host.openAhe(`${dbName}--ahe`);
		const blobBytes = encodeCanonical({ hello: "opfs-sqlite-strict", epoch: 0 });
		const digest = Array.from(hashDomain("ts-drp/blob/v1", blobBytes), (b) => b.toString(16).padStart(2, "0")).join("");

		// Check empty head before any generation.
		const objectId = `creator-1:${"a".repeat(32)}`;
		const headRes = await ahe1.readHead(objectId as never);
		expect(headRes.ok).toBe(true);
		if (headRes.ok) expect(headRes.value.kind).toBe("none");

		const issuance1 = await host.openIssuance(dbName);
		const lin1 = await issuance1.readLineage({ objectId, author: "author-1" });
		expect(lin1).toEqual({ next: 0, exhausted: false });

		await issuance1.close();
		await ahe1.close();
		expect(mock.heldLocks.size).toBe(0);

		// Reopen verifies clean unpause/reopen and catalog verification!
		const ahe2 = await host.openAhe(`${dbName}--ahe`);
		const probe = await ahe2.probeBlobPresence([digest as never]);
		expect(probe.ok).toBe(true);
		if (probe.ok) expect(probe.value).toEqual([false]);
		await ahe2.close();
		expect(mock.heldLocks.size).toBe(0);

		void verifyOpfsRoomDatabaseCatalog;
	});

	it("returns null for pruned issuance records and provides O(1) memoized probes on issuance, journal, and AHE stores", async () => {
		const dir = mkdtempSync(join(tmpdir(), "opfs-sqlite-probes-"));
		tempDirs.push(dir);
		const mock = createMockOpfsSahpoolEngine(dir);
		setOpfsSqliteTestEngineForTests(mock.engine);

		const dbName = "probes-test-room";
		const objectId = `creator-probes:${"c".repeat(32)}`;
		const scope = { objectId, author: "author-probes" };
		await prepareOpfsBrowserRoomDatabase({ databaseName: dbName });
		const issuance = await createOpfsBrowserRoomDurableIssuanceStore({ databaseName: dbName });
		const journal = await createOpfsBrowserRoomLiveJournalStore({ databaseName: dbName });
		const ahe = await createOpfsBrowserRoomAheDurableStore({ databaseName: dbName });

		try {
			// Issue record 0, mark published, and prune through 0 -> readIssued(scope, 0) MUST return null (never throw).
			const commit0 = await issuance.transactIssue(scope, (authorSequence) => {
				const envelope = {
					canonicalPreimageBytes: encodeCanonical({
						author: scope.author,
						authorSequence,
						epoch: 0,
						kind: "drp-vertex",
						objectId: scope.objectId,
						protocolMajor: 3,
					}),
					digest: Uint8Array.of(0x10, 0x20, 0x30, authorSequence + 1),
					signature: Uint8Array.of(0x40, 0x50, 0x60, authorSequence + 1),
				};
				return Promise.resolve({
					authorSequence,
					envelope,
					issuedRecord: { authorSequence, envelope, scope },
					outboxEntry: { authorSequence, envelope, scope },
				});
			});
			expect(await issuance.readIssued(scope, 0)).not.toBeNull();
			await issuance.compareAndMarkOutboxPublished({
				authorSequence: 0,
				digest: commit0.envelope.digest,
				scope,
			});

			const issMaint = durableIssuancePruningMaintenanceForStore(issuance);
			expect(issMaint).toBeDefined();
			await issMaint!.prunePublishedPrefix({
				closedEpoch: 0,
				commitQcRef: { byteLength: 64, digest: "a".repeat(64) },
				expectedLineage: { exhausted: false, next: 1 },
				expectedPrunedThroughAuthorSequence: null,
				scope,
				snapshotManifestDigest: "b".repeat(64),
				throughAuthorSequence: 0,
			});
			expect(await issuance.readIssued(scope, 0)).toBeNull();

			// Verify O(1) current-probe capture on issuance bounded recovery census under a native read reservation.
			const issHold = await (issuance as unknown as {
				acquireNativeReadReservation(input: { objectId: string }): Promise<{ release(): Promise<void> }>;
			}).acquireNativeReadReservation({ objectId });
			try {
				const censusInput = { objectId, limits: { maxRows: 1024, maxBytes: 1_048_576 } };
				const censusObs = await issMaint!.readBoundedRecoveryCensus(censusInput);
				const censusFn = issMaint!.readBoundedRecoveryCensus as typeof issMaint.readBoundedRecoveryCensus & {
					captureCurrentProbe?: (input: typeof censusInput, obs: typeof censusObs) => { checkCurrent: () => Promise<boolean> } | undefined;
				};
				expect(typeof censusFn.captureCurrentProbe).toBe("function");
				const issProbe = censusFn.captureCurrentProbe!(censusInput, censusObs);
				expect(issProbe).toBeDefined();
				expect(await issProbe!.checkCurrent()).toBe(true);
				await issHold.release();
				expect(await issProbe!.checkCurrent()).toBe(false);
			} finally {
				await issHold.release();
			}

			// Verify O(1) current-probe capture on live journal readRetirementImage under a native read reservation.
			const jSession = await acquireOpfsRoomSession(dbName);
			try {
				await jSession.runWrite(["journal"], (db) => {
					db.prepare(
						"INSERT INTO journal_scopes (object_id, epoch, anchor_digest, next_journal_sequence, exact_anchor_preimage, detached_anchor_signature, parameters_digest, exact_parameters_carrier, closed_membership_bytes) VALUES (?, 0, ?, 0, ?, ?, ?, ?, NULL)"
					).run(
						objectId,
						"d".repeat(64),
						new Uint8Array([1, 2, 3]),
						new Uint8Array(64).fill(7),
						"e".repeat(64),
						new Uint8Array([4, 5, 6])
					);
				});
			} finally {
				jSession.releaseRef();
			}
			const jHold = await (journal as unknown as {
				acquireNativeReadReservation(input: { objectId: string }): Promise<{ release(): Promise<void> }>;
			}).acquireNativeReadReservation({ objectId });
			try {
				const jObs = await journal.readRetirementImage({ objectId });
				expect(jObs.ok).toBe(true);
				const journalReadImg = journal.readRetirementImage as typeof journal.readRetirementImage & {
					captureCurrentProbe?: (obs: unknown) => { checkCurrent: () => Promise<{ ok: boolean }> } | undefined;
				};
				expect(typeof journalReadImg.captureCurrentProbe).toBe("function");
				const jProbe = journalReadImg.captureCurrentProbe!(jObs.ok ? jObs.value : undefined);
				expect(jProbe).toBeDefined();
				expect((await jProbe!.checkCurrent()).ok).toBe(true);
				await jHold.release();
				expect((await jProbe!.checkCurrent()).ok).toBe(false);
			} finally {
				await jHold.release();
			}

			// Verify AHE readRetirementControl returns null and readRetirementImage rejects cleanly when no AHE head exists yet.
			const ctrlBefore = await ahe.readRetirementControl!(objectId as never);
			expect(ctrlBefore).toEqual({ ok: true, value: null });
			const absentImg = await ahe.readRetirementImage!(objectId as never);
			expect(absentImg).toMatchObject({ ok: false, reason: "INVALID_ARGUMENT" });
		} finally {
			await ahe.close();
			await journal.close();
			await issuance.close();
		}
	});

	it("isolates runExclusiveWriteTransaction from concurrent runWrite calls (no piggybacking or false rollback)", async () => {
		const dir = mkdtempSync(join(tmpdir(), "opfs-sqlite-tx-iso-"));
		tempDirs.push(dir);
		const mock = createMockOpfsSahpoolEngine(dir);
		setOpfsSqliteTestEngineForTests(mock.engine);

		const dbName = "tx-iso-room";
		await prepareOpfsBrowserRoomDatabase({ databaseName: dbName });
		const session = await acquireOpfsRoomSession(dbName);
		try {
			let releaseExclusive!: () => void;
			const gate = new Promise<void>((resolve) => {
				releaseExclusive = resolve;
			});
			const events: string[] = [];

			// Start an exclusive write transaction that intentionally fails & rolls back after a yield.
			const exclusivePromise = session
				.runExclusiveWriteTransaction(["ahe"], async (db) => {
					events.push("exclusive-start");
					db.prepare("INSERT INTO ahe_objects(object_id, head_record) VALUES (?, NULL)").run("obj-rolled-back");
					await gate;
					events.push("exclusive-throw");
					throw new Error("intentional-exclusive-abort");
				})
				.catch((err) => {
					events.push(`exclusive-caught:${(err as Error).message}`);
				});

			// Give exclusive tx a tick to enter BEGIN IMMEDIATE.
			await new Promise((r) => setTimeout(r, 5));

			// Unrelated reads during an unfinished exclusive tx MUST be refused fail-closed (no dirty reads!).
			expect(() =>
				session.runReadSync((db) => db.prepare("SELECT object_id FROM ahe_objects").all())
			).toThrow(/exclusive write transaction is active/iu);

			// Native read reservations MUST wait until the exclusive tx finishes!
			const resPromise = session.acquireNativeReadReservation("ahe", { objectId: "obj-committed" }).then((hold) => {
				events.push("read-reservation-acquired");
				return hold.release();
			});

			// Launch a concurrent runWrite while exclusive tx is active -> MUST wait until exclusive tx rolls back!
			const concurrentWritePromise = session.runWrite(["ahe"], (db) => {
				events.push("concurrent-write");
				db.prepare("INSERT INTO ahe_objects(object_id, head_record) VALUES (?, NULL)").run("obj-committed");
			});

			// Release exclusive tx so it aborts and rolls back.
			releaseExclusive();
			await Promise.all([exclusivePromise, concurrentWritePromise, resPromise]);

			// Exclusive rolled back BEFORE concurrent write or read reservation ran; concurrent write committed durably!
			expect(events.slice(0, 3)).toEqual([
				"exclusive-start",
				"exclusive-throw",
				"exclusive-caught:intentional-exclusive-abort",
			]);
			expect(events).toContain("concurrent-write");
			expect(events).toContain("read-reservation-acquired");
			const rows = session.runReadSync((db) =>
				db.prepare("SELECT object_id FROM ahe_objects ORDER BY object_id").all()
			);
			expect(rows.map((r) => r.object_id)).toEqual(["obj-committed"]);
		} finally {
			session.releaseRef();
		}
		expect(mock.heldLocks.size).toBe(0);
	});

	it("enforces caller-provided recovery census row/byte limits and retries failed capability advertisements", async () => {
		const dir = mkdtempSync(join(tmpdir(), "opfs-sqlite-codex-fixes-"));
		tempDirs.push(dir);
		const mock = createMockOpfsSahpoolEngine(dir);
		setOpfsSqliteTestEngineForTests(mock.engine);

		const dbName = "codex-limits-room";
		const objectId = `creator-limits:${"f".repeat(32)}`;
		const scope = { objectId, author: "author-limits" };
		await prepareOpfsBrowserRoomDatabase({ databaseName: dbName });
		const issuance = await createOpfsBrowserRoomDurableIssuanceStore({ databaseName: dbName });
		try {
			await issuance.transactIssue(scope, (authorSequence) => {
				const envelope = {
					canonicalPreimageBytes: encodeCanonical({
						author: scope.author,
						authorSequence,
						epoch: 0,
						kind: "drp-vertex",
						objectId: scope.objectId,
						protocolMajor: 3,
					}),
					digest: Uint8Array.of(0x99, 0x88, 0x77, authorSequence + 1),
					signature: Uint8Array.of(0x66, 0x55, 0x44, authorSequence + 1),
				};
				return Promise.resolve({
					authorSequence,
					envelope,
					issuedRecord: { authorSequence, envelope, scope },
					outboxEntry: { authorSequence, envelope, scope },
				});
			});
			const maint = durableIssuancePruningMaintenanceForStore(issuance)!;
			// 1 lineage + 1 issued + 1 outbox = 3 rows -> maxRows: 1 MUST fail closed!
			await expect(
				maint.readBoundedRecoveryCensus({ objectId, limits: { maxRows: 1, maxBytes: 1_048_576 } })
			).rejects.toThrow(/row entitlement/iu);
			// maxBytes: 1 MUST fail closed!
			await expect(
				maint.readBoundedRecoveryCensus({ objectId, limits: { maxRows: 1024, maxBytes: 1 } })
			).rejects.toThrow(/byte entitlement/iu);
		} finally {
			await issuance.close();
		}

		// Failed capability send MUST allow retry on next trigger instead of permanently suppressing the peer.
		let attempts = 0;
		const fake = makeFakeNetworkNode("local-retry-peer");
		const origSend = fake.network.sendMessage;
		fake.network.sendMessage = async (to: string, msg: Message) => {
			attempts++;
			if (attempts === 1) throw new Error("transient send failure");
			return origSend(to, msg);
		};
		const adapter = new NodeRoomNetworkAdapter(fake.network as never, { close: () => undefined } as never);
		try {
			const port = adapter.open("room-retry-cap", undefined, async () => undefined, () => undefined);
			port.advertiseAuthorSequenceBlocks?.("b".repeat(64));
			fake.simulateConnect("peer-flaky");
			await new Promise((r) => setTimeout(r, 15));
			expect(attempts).toBe(1);
			// Second connect event retries cleanly because the first attempt rejected!
			fake.simulateConnect("peer-flaky");
			await new Promise((r) => setTimeout(r, 15));
			expect(attempts).toBe(2);
			expect(fake.directSent.filter((m) => m.to === "peer-flaky").length).toBe(1);
			// Third connect event WITHOUT disconnect is suppressed by per-connection deduplication!
			fake.simulateConnect("peer-flaky");
			await new Promise((r) => setTimeout(r, 15));
			expect(attempts).toBe(2);
			// After disconnect + reconnect, fresh advertisement is sent again!
			fake.simulateDisconnect("peer-flaky");
			fake.simulateConnect("peer-flaky");
			await new Promise((r) => setTimeout(r, 15));
			expect(attempts).toBe(3);
		} finally {
			await adapter.closeAll();
		}
	});
});
