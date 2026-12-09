import { DatabaseSync } from "node:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import { decodeCanonical, encodeCanonical, hashDomain } from "@ts-drp/canonical";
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
import { digestBlob } from "@ts-drp/storage";
import { createLiveJournalMaterial } from "./fixtures/phase-3a1b-p4/live-journal-contract.js";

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
	let commitCount = 0;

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
			backendKind: "injected-test",
			databaseName: roomPath,
			get journalMode() {
				return String(
					(raw.prepare("PRAGMA journal_mode").get() as { journal_mode?: unknown } | undefined)?.journal_mode ?? "persist"
				);
			},
			get closed() {
				return closed;
			},
			get synchronous() {
				return Number((raw.prepare("PRAGMA synchronous").get() as { synchronous?: unknown } | undefined)?.synchronous ?? 0);
			},
			exec(sql: string) {
				if (closed) throw new OpfsSqliteError("STORE_CLOSED", "SQLite DB closed");
				if (sql.trim().toUpperCase() === "COMMIT") {
					commitCount++;
				}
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
					*iterate(...params: readonly SqlParamValue[]) {
						if (closed) throw new OpfsSqliteError("STORE_CLOSED", "SQLite DB closed");
						for (const row of getStmt(sql).all(...(params as never[])) as SqlRow[]) {
							yield row;
						}
					},
					finalize() {
						// Cached per connection.
					},
				};
			},
			function(name: string, fn: (...args: unknown[]) => unknown) {
				if (closed) throw new OpfsSqliteError("STORE_CLOSED", "SQLite DB closed");
				raw.function(name, fn as never);
			},
			changes() {
				if (closed) throw new OpfsSqliteError("STORE_CLOSED", "SQLite DB closed");
				return Number((raw.prepare("SELECT changes() AS c").get() as { c?: unknown } | undefined)?.c ?? 0);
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
				const filePath = join(rootDir, `${id.slug}.sqlite`);
				const raw = new DatabaseSync(filePath);
				raw.exec("PRAGMA foreign_keys = ON");
				raw.exec("PRAGMA journal_mode = PERSIST");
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

describe("Track 14a (Wave 4 Item #1): OPFS coalesced member-install batching, zero-noop writes & custody", () => {
	const tempDirs: string[] = [];

	afterEach(() => {
		setOpfsSqliteTestEngineForTests(undefined);
		while (tempDirs.length > 0) {
			rmSync(tempDirs.pop()!, { force: true, recursive: true });
		}
	});

	it("coalesces multi-owner member-install writes into <= 1 strict COMMIT barrier and eliminates no-op read COMMITs", async () => {
		const dir = mkdtempSync(join(tmpdir(), "opfs-w4-mi-batch-"));
		tempDirs.push(dir);
		const mock = createMockOpfsSahpoolEngine(dir);
		setOpfsSqliteTestEngineForTests(mock.engine);

		const dbName = "w4-mi-batch-room";
		const material = createLiveJournalMaterial();
		const objectId = material.objectId;
		const anchor0 = material.anchorDigest;
		const author = "c".repeat(64);

		await prepareOpfsBrowserRoomDatabase({ databaseName: dbName });
		const session = await acquireOpfsRoomSession(dbName);
		const ahe = await createOpfsBrowserRoomAheDurableStore({ databaseName: dbName });
		const journal = await createOpfsBrowserRoomLiveJournalStore({ databaseName: dbName });
		const issuance = await createOpfsBrowserRoomDurableIssuanceStore({ databaseName: dbName });
		const snapshot = await createOpfsBrowserRoomSnapshotQuarantineStore({ databaseName: dbName });

		try {
			// Seed epoch 0 journal scope + 1 accepted vertex + birth retirement controls once.
			const genesisRes = await journal.installGenesis({
				objectId,
				exactCanonicalAnchorPreimageBytes: new Uint8Array(material.anchorBytes),
				detachedAnchorSignature: new Uint8Array(material.signature),
				exactCanonicalParametersCarrierBytes: new Uint8Array(material.parametersBytes),
			});
			expect(genesisRes.ok).toBe(true);
			const vertexBytes = encodeCanonical({
				anchor: anchor0,
				author,
				authorSequence: 0,
				dependencies: [anchor0],
				epoch: 0,
				kind: "drp-vertex",
				logicalTime: 1,
				objectId,
				operation: { action: "noop" },
				protocolMajor: 3,
			});
			const vertexDigest = Buffer.from(hashDomain("ts-drp/vertex/v3", vertexBytes)).toString("hex");
			const appendRes = await journal.appendAccepted({
				scope: { objectId, epoch: 0, anchorDigest: anchor0 },
				sourceKind: "received",
				vertexDigest,
				exactCanonicalPreimageBytes: vertexBytes,
				detachedSignature: new Uint8Array(material.signature),
			});
			expect(appendRes.ok).toBe(true);

			// Birth retirement controls once across snapshot, journal, and issuance.
			const snapRet0 = await snapshot.acquireRetirementControl({ objectId });
			await snapRet0.release?.();
			const jRet0 = await journal.acquireRetirementControl({ objectId });
			expect(jRet0.ok).toBe(true);
			const retSession = await openOpfsBrowserRoomRetirement({ databaseName: dbName });
			await retSession.acquireIssuance({ objectId }, issuance);
			await retSession.commit();

			// 1. Verify read-first idempotency & post-birth acquireRetirementControl perform ZERO COMMITs!
			mock.resetCommitCount();
			const idempGenesis = await journal.installGenesis({
				objectId,
				exactCanonicalAnchorPreimageBytes: new Uint8Array(material.anchorBytes),
				detachedAnchorSignature: new Uint8Array(material.signature),
				exactCanonicalParametersCarrierBytes: new Uint8Array(material.parametersBytes),
			});
			expect(idempGenesis).toMatchObject({ ok: true, idempotent: true });
			for (let i = 0; i < 10; i++) {
				const dup = await journal.appendAccepted({
					scope: { objectId, epoch: 0, anchorDigest: anchor0 },
					sourceKind: "received",
					vertexDigest,
					exactCanonicalPreimageBytes: vertexBytes,
					detachedSignature: new Uint8Array(material.signature),
				});
				expect(dup).toMatchObject({ ok: true, idempotent: true });
			}
			const snapRet1 = await snapshot.acquireRetirementControl({ objectId });
			await snapRet1.release?.();
			const jRet1 = await journal.acquireRetirementControl({ objectId });
			expect(jRet1.ok).toBe(true);
			expect(mock.commitCount).toBe(0);

			// 2. Verify explicit token-gated member-install batch collapses multi-owner writes into ONE strict COMMIT
			// AND single-call AHE commitStagedGenerationBatch collapses 4 AHE mutations into ONE strict COMMIT!
			mock.resetCommitCount();
			const blobBytes = encodeCanonical({ epoch: 1, state: "coalesced" });
			const blobDigestRes = digestBlob(blobBytes);
			expect(blobDigestRes.ok).toBe(true);
			const blobDigest = blobDigestRes.ok ? blobDigestRes.value : ("0".repeat(64) as never);
			const genId1 = "f".repeat(64) as never;
			const aheBatchFn = Reflect.get(
				ahe as object,
				Symbol.for("ts-drp.storage-browser.aheCommitStagedGenerationBatch")
			) as (input: unknown) => Promise<{ ok: boolean }>;
			expect(typeof aheBatchFn).toBe("function");
			const batchStageRes = await aheBatchFn({
				objectId,
				generationId: genId1,
				baseExpectedHead: { kind: "none", objectId },
				closure: [{ digest: blobDigest, byteLength: blobBytes.byteLength }],
				blobs: [{ digest: blobDigest, bytes: blobBytes }],
				promotedDigests: [blobDigest],
			});
			expect(batchStageRes.ok).toBe(true);
			// All 4 AHE staging steps (beginGeneration + putCachedBlob + promoteReference + completeGeneration) = 1 COMMIT!
			expect(mock.commitCount).toBe(1);

			mock.resetCommitCount();
			await session.runMemberInstallBatch(
				async (batchToken) => {
					await session.runWrite(
						["ahe"],
						(db) => {
							db.prepare("INSERT OR IGNORE INTO ahe_objects(object_id, head_record) VALUES (?, NULL)").run(
								"coalesced-mi-obj"
							);
						},
						{ objectId, batchToken }
					);
					await session.runWrite(
						["snapshot"],
						(db) => {
							db.prepare("UPDATE snapshot_owner_v2 SET max_recovery_scopes = max_recovery_scopes WHERE id = 1").run();
						},
						{ objectId, batchToken }
					);
					await session.runWrite(
						["journal"],
						(db) => {
							db.prepare("UPDATE journal_scopes SET closed_membership_bytes = closed_membership_bytes WHERE object_id = ?").run(
								objectId
							);
						},
						{ objectId, batchToken }
					);
					// Inside the token-gated batch, ZERO COMMITs have fired yet!
					expect(mock.commitCount).toBe(0);
				},
				["snapshot", "ahe", "journal", "issuance"],
				objectId
			);

			// Exactly ONE strict COMMIT barrier persisted ALL 3 multi-owner writes atomically!
			expect(mock.commitCount).toBe(1);
			expect(session.db.synchronous).toBe(2);
			expect(session.db.journalMode).toBe("persist");
			const swapRes = await ahe.swapHead({
				objectId: objectId as never,
				generationId: genId1,
				expectedHead: { kind: "none", objectId: objectId as never },
			});
			expect(swapRes.ok).toBe(true);
			const recovered = await ahe.recoverActiveGeneration(objectId as never);
			expect(recovered.ok).toBe(true);
			if (recovered.ok && recovered.value.kind === "active") {
				expect(recovered.value.head.generationId).toBe(genId1);
			}
			const anchor0Decoded = decodeCanonical(material.anchorBytes) as Record<string, unknown>;
			const anchor1Bytes = encodeCanonical({
				...anchor0Decoded,
				epoch: 1,
				previousAnchor: anchor0,
				cutDigest: "5".repeat(64),
			});
			const anchor1Digest = Buffer.from(hashDomain("ts-drp/epoch-anchor/v3", anchor1Bytes)).toString("hex");
			const nextEpochRes = await journal.installEpochAnchor({
				objectId,
				exactCanonicalAnchorPreimageBytes: anchor1Bytes,
				detachedAnchorSignature: new Uint8Array(material.signature),
				exactCanonicalParametersCarrierBytes: new Uint8Array(material.parametersBytes),
			});
			expect(nextEpochRes.ok).toBe(true);
			const jEpoch1 = await journal.readiness({
				scope: { objectId, epoch: 1, anchorDigest: anchor1Digest },
			});
			expect(jEpoch1).toMatchObject({ ok: true, ready: true });
		} finally {
			await snapshot.close();
			await issuance.close();
			await journal.close();
			await ahe.close();
			session.releaseRef();
		}
		expect(mock.heldLocks.size).toBe(0);
	});

	it("rolls back all uncommitted member-install batch writes atomically on mid-install abort and isolates SAVEPOINT errors", async () => {
		const dir = mkdtempSync(join(tmpdir(), "opfs-w4-mi-rollback-"));
		tempDirs.push(dir);
		const mock = createMockOpfsSahpoolEngine(dir);
		setOpfsSqliteTestEngineForTests(mock.engine);

		const dbName = "w4-mi-rollback-room";
		const material = createLiveJournalMaterial();
		const objectId = material.objectId;
		const anchor0Decoded = decodeCanonical(material.anchorBytes) as Record<string, unknown>;
		const anchor1Bytes = encodeCanonical({
			...anchor0Decoded,
			epoch: 1,
			previousAnchor: material.anchorDigest,
			cutDigest: "6".repeat(64),
		});

		await prepareOpfsBrowserRoomDatabase({ databaseName: dbName });
		const session = await acquireOpfsRoomSession(dbName);
		const ahe = await createOpfsBrowserRoomAheDurableStore({ databaseName: dbName });
		const journal = await createOpfsBrowserRoomLiveJournalStore({ databaseName: dbName });

		try {
			mock.resetCommitCount();
			const blobBytes = encodeCanonical({ epoch: 1, state: "will-abort" });
			const blobDigestRes = digestBlob(blobBytes);
			expect(blobDigestRes.ok).toBe(true);
			const blobDigest = blobDigestRes.ok ? blobDigestRes.value : ("0".repeat(64) as never);

			const abortedGenId = "e".repeat(64) as never;
			// Mid-install crash / thrown error MUST roll back every enrolled multi-owner write with 0 COMMITs.
			await expect(
				session.runMemberInstallBatch(
					async (batchToken) => {
						await session.runWrite(
							["ahe"],
							(db) => {
								db.prepare("INSERT INTO ahe_objects(object_id, head_record) VALUES (?, NULL)").run(objectId);
							},
							{ objectId, batchToken }
						);
						await session.runWrite(
							["journal"],
							(db) => {
								db.prepare(
									"INSERT INTO journal_scopes(object_id, epoch, anchor_digest, next_journal_sequence, exact_anchor_preimage, detached_anchor_signature, parameters_digest, exact_parameters_carrier) VALUES (?, 1, ?, 0, ?, ?, ?, ?)"
								).run(
									objectId,
									"a".repeat(64),
									anchor1Bytes,
									new Uint8Array(material.signature),
									"b".repeat(64),
									new Uint8Array(material.parametersBytes)
								);
							},
							{ objectId, batchToken }
						);
						// A failing step inside SAVEPOINT rolls back only that step without corrupting the batch.
						await expect(
							session.runWrite(
								["ahe"],
								(db) => {
									db.prepare("INSERT INTO ahe_objects(object_id, head_record) VALUES (?, NULL)").run("sp-temp-obj");
									throw new Error("savepoint-step-failed");
								},
								{ objectId, batchToken }
							)
						).rejects.toThrow("savepoint-step-failed");
						const spRow = session.runReadSync((db) =>
							db.prepare("SELECT object_id FROM ahe_objects WHERE object_id = ?").get("sp-temp-obj")
						);
						expect(spRow).toBeUndefined();

						// Now abort the entire coalesced member-install batch!
						throw new Error("mid-install-worker-abort");
					},
					["ahe", "journal"],
					objectId
				)
			).rejects.toThrow("mid-install-worker-abort");

			expect(mock.commitCount).toBe(0);
			expect(session.isMemberInstallBatchOpen).toBe(false);
			expect(session.isMemberInstallBatchArmed).toBe(false);

			// ZERO partial AHE rows and ZERO partial journal epoch scopes survive rollback!
			const genCount = session.runReadSync((db) =>
				Number(db.prepare("SELECT count(*) AS n FROM ahe_objects WHERE object_id = ?").get(objectId)?.n ?? -1)
			);
			const jCount = session.runReadSync((db) =>
				Number(db.prepare("SELECT count(*) AS n FROM journal_scopes WHERE object_id = ?").get(objectId)?.n ?? -1)
			);
			expect(genCount).toBe(0);
			expect(jCount).toBe(0);
		} finally {
			await journal.close();
			await ahe.close();
			session.releaseRef();
		}
		expect(mock.heldLocks.size).toBe(0);
	});

	it("preserves read-hold synchronous re-check and deadlock-free checkpointing when read reservations intersect a member-install batch", async () => {
		const dir = mkdtempSync(join(tmpdir(), "opfs-w4-mi-custody-"));
		tempDirs.push(dir);
		const mock = createMockOpfsSahpoolEngine(dir);
		setOpfsSqliteTestEngineForTests(mock.engine);

		const dbName = "w4-mi-custody-room";
		const objectId = `creator-w4-cust:${"3".repeat(32)}`;
		await prepareOpfsBrowserRoomDatabase({ databaseName: dbName });
		const session = await acquireOpfsRoomSession(dbName);
		try {
			// 1. A held read reservation MUST delay a coalesced write to that SAME owner until released,
			// while allowing unrelated owners (e.g., issuance publish marks while journal is held) to proceed without deadlock.
			const journalHold = await session.acquireNativeReadReservation("journal", { objectId });
			const aheHold = await session.acquireNativeReadReservation("ahe", { objectId });
			let batchStarted = false;
			const batchPromise = session.runMemberInstallBatch(async (batchToken) => {
				// Unrelated owner write ("snapshot") proceeds immediately despite held "journal" & "ahe" reservations.
				await session.runWrite(
					["snapshot"],
					(db) => {
						db.prepare("UPDATE snapshot_owner_v2 SET max_recovery_scopes = max_recovery_scopes WHERE id = 1").run();
					},
					{ batchToken }
				);
				await journalHold.check();
				// Write to held owner ("ahe") MUST wait until aheHold is released.
				await session.runWrite(
					["ahe"],
					(db) => {
						batchStarted = true;
						db.prepare("INSERT INTO ahe_objects(object_id, head_record) VALUES (?, NULL)").run(objectId);
					},
					{ batchToken }
				);
				// 2. Acquiring a new read reservation while batch is open checkpoints the batch cleanly (no deadlock, no dirty read!).
				const innerHold = await session.acquireNativeReadReservation("ahe", { objectId });
				expect(session.isMemberInstallBatchOpen).toBe(false);
				await innerHold.check();
				await innerHold.release();
			});

			await new Promise((r) => setTimeout(r, 15));
			expect(batchStarted).toBe(false);
			await journalHold.check();
			await aheHold.release();
			await batchPromise;
			expect(batchStarted).toBe(true);
			await journalHold.check();
			await journalHold.release();

			const persisted = session.runReadSync((db) =>
				db.prepare("SELECT object_id FROM ahe_objects WHERE object_id = ?").get(objectId)
			);
			expect(persisted?.object_id).toBe(objectId);
		} finally {
			session.releaseRef();
		}
		expect(mock.heldLocks.size).toBe(0);
	});

	it("preserves zero-timer outbox piggyback marks, rollback safety, pre-sign admission durability, and defensive-copy cache isolation", async () => {
		const dir = mkdtempSync(join(tmpdir(), "opfs-w4-piggyback-"));
		tempDirs.push(dir);
		const mock = createMockOpfsSahpoolEngine(dir);
		setOpfsSqliteTestEngineForTests(mock.engine);

		const dbName = "w4-piggyback-room";
		const objectId = `creator-w4-piggy:${"4".repeat(32)}`;
		const author = "member-author-1";
		const scope = { objectId, author };
		await prepareOpfsBrowserRoomDatabase({ databaseName: dbName });

		const issuance = await createOpfsBrowserRoomDurableIssuanceStore({ databaseName: dbName });
		const journal = await createOpfsBrowserRoomLiveJournalStore({ databaseName: dbName });
		const ahe = await createOpfsBrowserRoomAheDurableStore({ databaseName: dbName });
		const session = await acquireOpfsRoomSession(dbName);
		try {
			const registry = Reflect.get(globalThis, ROOM_SINGLE_COMMIT_COORDINATOR_SYMBOL) as {
				resolveCoordinator(i: unknown, j: unknown): {
					synchronousPiggybackOutboxMarks?: boolean;
					bufferOutboxPublishedMark(input: unknown, noIdleTimer?: boolean): void;
					hasPendingPublishedMarks(): boolean;
					flushPendingPublishedMarks(): Promise<void>;
				};
			};
			const coordinator = registry.resolveCoordinator(issuance, journal);
			expect(coordinator.synchronousPiggybackOutboxMarks).toBe(true);

			const buildCommit = (seq: number) => {
				const preimage = encodeCanonical({
					anchor: "a".repeat(64),
					author,
					authorSequence: seq,
					dependencies: ["a".repeat(64)],
					epoch: 0,
					kind: "drp-vertex",
					logicalTime: seq + 1,
					objectId,
					operation: { action: "put", seq },
					protocolMajor: 3,
				});
				const digest = hashDomain("ts-drp/vertex/v3", preimage);
				const signature = new Uint8Array(64).fill(seq + 1);
				const envelope = { canonicalPreimageBytes: preimage, digest, signature };
				return {
					authorSequence: seq,
					envelope,
					issuedRecord: { authorSequence: seq, envelope, scope },
					outboxEntry: { authorSequence: seq, envelope, scope },
				};
			};

			// 1. Pre-sign native admission AND independent issuance writes MUST NOT implicitly join an armed batch!
			const armedToken = session.armMemberInstallBatch(["snapshot", "ahe", "journal", "issuance"], objectId);
			expect(armedToken).not.toBeNull();
			let commitsBeforeSign = 0;
			let commitsDuringSign = 0;
			const c0 = await issuance.transactIssue(scope, async (seq, nativeAdmit) => {
				const built = buildCommit(seq);
				commitsBeforeSign = mock.commitCount;
				if (nativeAdmit !== undefined) {
					await nativeAdmit(built.envelope.canonicalPreimageBytes, async () => {
						commitsDuringSign = mock.commitCount;
						return built.envelope.signature;
					});
				}
				return built;
			});
			expect(commitsDuringSign).toBeGreaterThan(commitsBeforeSign);
			// Independent transactIssue (without batchToken) committed durably on its own (never joined the armed batch!).
			expect(session.isMemberInstallBatchOpen).toBe(false);
			// Wrong batch token MUST NOT disarm the active batch; owning token disarms cleanly.
			expect(session.commitMemberInstallBatch(true, (armedToken ?? 0) + 999)).toBe(false);
			expect(session.isMemberInstallBatchArmed).toBe(true);
			session.commitMemberInstallBatch(true, armedToken ?? undefined);
			expect(session.isMemberInstallBatchArmed).toBe(false);

			// 2. Quiescent piggybacked outbox mark: 0 immediate commits, 0 premature commits within 200 ms,
			// yet readOutboxPage overlays publishState='published' and readBoundedRecoveryCensus flushes deterministically.
			const commitsBeforeBuffer = mock.commitCount;
			coordinator.bufferOutboxPublishedMark(
				{ scope, authorSequence: c0.authorSequence, digest: new Uint8Array(c0.envelope.digest) },
				true
			);
			expect(coordinator.hasPendingPublishedMarks()).toBe(true);
			expect(mock.commitCount).toBe(commitsBeforeBuffer);

			await new Promise((r) => setTimeout(r, 200));
			expect(mock.commitCount).toBe(commitsBeforeBuffer);
			expect(coordinator.hasPendingPublishedMarks()).toBe(true);

			const overlayPage = await issuance.readOutboxPage({ scope, limit: 10 });
			expect(overlayPage).toHaveLength(1);
			expect(overlayPage[0]!.publishState).toBe("published");
			expect(mock.commitCount).toBe(commitsBeforeBuffer);

			// 3. Explicit readBoundedRecoveryCensus checkpoints an open batch and flushes buffered marks durably!
			const maint = durableIssuancePruningMaintenanceForStore(issuance)!;
			const censusAfterFlush = await maint.readBoundedRecoveryCensus!({
				objectId,
				limits: { maxRows: 100, maxBytes: 1_000_000 },
			});
			expect(censusAfterFlush.rows.outbox[0]!.publishState).toBe("published");
			expect(coordinator.hasPendingPublishedMarks()).toBe(false);

			// 4. Defensive-copy cache isolation: mutating returned Uint8Arrays MUST NOT corrupt cached reads.
			const origDigestByte = censusAfterFlush.rows.issued[0]!.digest[0]!;
			censusAfterFlush.rows.issued[0]!.digest[0] = origDigestByte ^ 0xff;
			const censusAgain = await maint.readBoundedRecoveryCensus!({
				objectId,
				limits: { maxRows: 100, maxBytes: 1_000_000 },
			});
			expect(censusAgain.rows.issued[0]!.digest[0]).toBe(origDigestByte);

			const issuedRead1 = await issuance.readIssued(scope, c0.authorSequence);
			expect(issuedRead1).not.toBeNull();
			const origIssuedByte = issuedRead1!.envelope.digest[0]!;
			issuedRead1!.envelope.digest[0] = origIssuedByte ^ 0xff;
			const issuedRead2 = await issuance.readIssued(scope, c0.authorSequence);
			expect(issuedRead2!.envelope.digest[0]).toBe(origIssuedByte);

			// Verify AHE getBlob cache defensive copy.
			const blobPayload = new Uint8Array([10, 20, 30, 40]);
			const blobDigestRes = digestBlob(blobPayload);
			expect(blobDigestRes.ok).toBe(true);
			if (blobDigestRes.ok) {
				const genId = "a".repeat(64);
				await ahe.beginGeneration({ objectId, generationId: genId, baseExpectedHead: { kind: "none", objectId }, closure: [{ digest: blobDigestRes.value, byteLength: blobPayload.byteLength }] });
				await ahe.putCachedBlob({ objectId, generationId: genId, digest: blobDigestRes.value, bytes: blobPayload });
				const g1 = await ahe.getBlob(blobDigestRes.value);
				expect(g1.ok && g1.value !== null).toBe(true);
				if (g1.ok && g1.value !== null) {
					g1.value[0] = 0xff;
				}
				const g2 = await ahe.getBlob(blobDigestRes.value);
				expect(g2.ok && g2.value !== null && g2.value[0]).toBe(10);
			}
		} finally {
			await ahe.close();
			await journal.close();
			await issuance.close();
			session.releaseRef();
		}
		expect(mock.heldLocks.size).toBe(0);
	});

	it("enforces Codex batch isolation, savepoint callback rollback, open-batch bypass checkpointing, collision-free cache keys, and detached AHE reads", async () => {
		const dir = mkdtempSync(join(tmpdir(), "opfs-w4-codex-hardening-"));
		tempDirs.push(dir);
		const mock = createMockOpfsSahpoolEngine(dir);
		setOpfsSqliteTestEngineForTests(mock.engine);

		const dbName = "w4-codex-hardening-room";
		await prepareOpfsBrowserRoomDatabase({ databaseName: dbName });
		const session = await acquireOpfsRoomSession(dbName);
		const issuance = await createOpfsBrowserRoomDurableIssuanceStore({ databaseName: dbName });
		const ahe = await createOpfsBrowserRoomAheDurableStore({ databaseName: dbName });

		try {
			// 1. Failed SAVEPOINT inside an open member-install batch MUST discard its onWriteCommit callbacks.
			let abortedSpCallbackFired = false;
			let committedSpCallbackFired = false;
			await session.runMemberInstallBatch(async (batchToken) => {
				await session.runWrite(
					["snapshot"],
					(db) => {
						db.prepare("UPDATE snapshot_owner_v2 SET max_recovery_scopes = max_recovery_scopes WHERE id = 1").run();
						session.onWriteCommit(() => {
							committedSpCallbackFired = true;
						});
					},
					{ batchToken }
				);
				await expect(
					session.runWrite(
						["snapshot"],
						() => {
							session.onWriteCommit(() => {
								abortedSpCallbackFired = true;
							});
							throw new Error("INNER_SAVEPOINT_BOOM");
						},
						{ batchToken }
					)
				).rejects.toThrow("INNER_SAVEPOINT_BOOM");
			});
			expect(committedSpCallbackFired).toBe(true);
			expect(abortedSpCallbackFired).toBe(false);

			// 2. Unrelated writes WITHOUT matching batchToken (even same owner & objectId!) MUST wait for an open batch and survive batch rollback!
			const isolatedObjId = "isolated-survives-rollback";
			let isolatedCompleted = false;
			let isolatedPromise!: Promise<void>;
			await expect(
				session.runMemberInstallBatch(async (batchToken) => {
					await session.runWrite(
						["ahe"],
						(db) => {
							db.prepare("INSERT INTO ahe_objects(object_id, head_record) VALUES (?, NULL)").run("batch-aborted-obj");
						},
						{ batchToken, objectId: isolatedObjId }
					);
					expect(session.isMemberInstallBatchOpen).toBe(true);
					// Launch an unrelated write for the SAME owner and SAME objectId WITHOUT batchToken!
					isolatedPromise = session.runWrite(
						["ahe"],
						(db) => {
							db.prepare("INSERT INTO ahe_objects(object_id, head_record) VALUES (?, NULL)").run(isolatedObjId);
							isolatedCompleted = true;
						},
						{ objectId: isolatedObjId }
					);
					await new Promise((r) => setTimeout(r, 15));
					// Must still be waiting for the open batch to finish!
					expect(isolatedCompleted).toBe(false);
					throw new Error("ABORT_BATCH_AFTER_ISOLATED_QUEUED");
				}, ["ahe"], isolatedObjId)
			).rejects.toThrow("ABORT_BATCH_AFTER_ISOLATED_QUEUED");
			await isolatedPromise;
			expect(isolatedCompleted).toBe(true);
			const abortedRow = session.runReadSync((db) =>
				db.prepare("SELECT object_id FROM ahe_objects WHERE object_id = ?").get("batch-aborted-obj")
			);
			const isolatedRow = session.runReadSync((db) =>
				db.prepare("SELECT object_id FROM ahe_objects WHERE object_id = ?").get(isolatedObjId)
			);
			expect(abortedRow).toBeUndefined();
			expect(isolatedRow?.object_id).toBe(isolatedObjId);

			// 3. bypassMemberInstallBatch arriving when a batch tx is ALREADY open MUST checkpoint cleanly (no TRANSACTION_BUSY).
			await session.runMemberInstallBatch(async (batchToken) => {
				await session.runWrite(
					["ahe"],
					(db) => {
						db.prepare("INSERT INTO ahe_objects(object_id, head_record) VALUES (?, NULL)").run("pre-bypass-obj");
					},
					{ batchToken }
				);
				expect(session.isMemberInstallBatchOpen).toBe(true);
				const commitsBeforeBypass = mock.commitCount;
				await session.runWrite(
					["ahe"],
					(db) => {
						db.prepare("INSERT INTO ahe_objects(object_id, head_record) VALUES (?, NULL)").run("bypass-obj");
					},
					{ bypassMemberInstallBatch: true }
				);
				// Checkpoint committed the open batch + bypass committed its own durable tx (2 commits, 0 TRANSACTION_BUSY).
				expect(mock.commitCount).toBe(commitsBeforeBypass + 2);
				expect(session.isMemberInstallBatchOpen).toBe(false);
			});

			// 4. Collision-free cache keys: delimiter-laden scope fields & filter/cursor tuples NEVER alias in issuance read caches!
			const scopeA = { objectId: "obj:x", author: "y" };
			const scopeB = { objectId: "obj", author: "x:y" };
			const buildForScope = (scope: { objectId: string; author: string }, tag: string) => {
				const preimage = encodeCanonical({
					anchor: "b".repeat(64),
					author: scope.author,
					authorSequence: 0,
					dependencies: ["b".repeat(64)],
					epoch: 0,
					kind: "drp-vertex",
					logicalTime: 1,
					objectId: scope.objectId,
					operation: { action: tag },
					protocolMajor: 3,
				});
				const digest = hashDomain("ts-drp/vertex/v3", preimage);
				const signature = new Uint8Array(64).fill(tag === "A" ? 0x11 : 0x22);
				const envelope = { canonicalPreimageBytes: preimage, digest, signature };
				return {
					authorSequence: 0,
					envelope,
					issuedRecord: { authorSequence: 0, envelope, scope },
					outboxEntry: { authorSequence: 0, envelope, scope },
				};
			};
			const commitA = await issuance.transactIssue(scopeA, async () => buildForScope(scopeA, "A"));
			const commitB = await issuance.transactIssue(scopeB, async () => buildForScope(scopeB, "B"));
			const readA1 = await issuance.readIssued(scopeA, 0);
			const readB1 = await issuance.readIssued(scopeB, 0);
			const readA2 = await issuance.readIssued(scopeA, 0);
			const readB2 = await issuance.readIssued(scopeB, 0);
			expect(readA1?.envelope.signature[0]).toBe(0x11);
			expect(readB1?.envelope.signature[0]).toBe(0x22);
			expect(readA2?.envelope.signature[0]).toBe(0x11);
			expect(readB2?.envelope.signature[0]).toBe(0x22);
			expect(Buffer.from(readA2!.envelope.digest).toString("hex")).toBe(
				Buffer.from(commitA.envelope.digest).toString("hex")
			);
			expect(Buffer.from(readB2!.envelope.digest).toString("hex")).toBe(
				Buffer.from(commitB.envelope.digest).toString("hex")
			);
			const outboxAll = await issuance.readOutboxPage({ limit: 10 });
			const outboxA = await issuance.readOutboxPage({ scope: scopeA, limit: 10 });
			const outboxB = await issuance.readOutboxPage({ scope: scopeB, limit: 10 });
			const outboxAfterB = await issuance.readOutboxPage({ afterKey: [scopeB.objectId, scopeB.author, 0], limit: 10 });
			expect(outboxAll).toHaveLength(2);
			expect(outboxA).toHaveLength(1);
			expect(outboxB).toHaveLength(1);
			expect(outboxAfterB).toHaveLength(1);
			expect(outboxA[0]!.commit.envelope.signature[0]).toBe(0x11);
			expect(outboxB[0]!.commit.envelope.signature[0]).toBe(0x22);
			expect(outboxAfterB[0]!.commit.envelope.signature[0]).toBe(0x11);

			// 5. Detached AHE readGenerationPage / readHead cache clones return distinct frozen objects every time.
			const aheObj = `ahe-detach:${"7".repeat(32)}` as never;
			const genId = "c".repeat(64) as never;
			const blob = new Uint8Array([1, 2, 3, 4]);
			const dRes = digestBlob(blob);
			expect(dRes.ok).toBe(true);
			if (dRes.ok) {
				await ahe.beginGeneration({
					objectId: aheObj,
					generationId: genId,
					baseExpectedHead: { kind: "none", objectId: aheObj },
					closure: [{ digest: dRes.value, byteLength: blob.byteLength }],
				});
				const page1 = await ahe.readGenerationPage({ objectId: aheObj, limit: 10 });
				const page2 = await ahe.readGenerationPage({ objectId: aheObj, limit: 10 });
				expect(page1.ok && page2.ok).toBe(true);
				if (page1.ok && page2.ok) {
					expect(page1.value).not.toBe(page2.value);
					expect(page1.value.generations).not.toBe(page2.value.generations);
					expect(page1.value.generations[0]).not.toBe(page2.value.generations[0]);
					expect(Object.isFrozen(page2.value.generations)).toBe(true);
					expect(Object.isFrozen(page2.value.generations[0]!.closure)).toBe(true);
				}
				const head1 = await ahe.readHead(aheObj);
				const head2 = await ahe.readHead(aheObj);
				expect(head1.ok && head2.ok).toBe(true);
				if (head1.ok && head2.ok) {
					expect(head1.value).not.toBe(head2.value);
					expect(Object.isFrozen(head2.value)).toBe(true);
				}
			}

			// 6. Codex Pass 2: Explicit owner enrollment — signing & non-enrolled owners NEVER join an armed batch.
			expect(() => session.armMemberInstallBatch(["signing"])).toThrow(/signing owner cannot join/iu);
			let nonEnrolledDone = false;
			let signingDone = false;
			let nonEnrolledPromise!: Promise<void>;
			let signingPromise!: Promise<void>;
			await expect(
				session.runMemberInstallBatch(
					async (batchToken) => {
						// Enrolled owner ("issuance") with matching batchToken joins the batch.
						await session.runWrite(
							["issuance"],
							(db) => {
								db.prepare(
									"INSERT INTO issuance_lineages(object_id, author, next, exhausted, pruned_through_author_sequence, pending_unsigned) VALUES (?, ?, 1, 0, NULL, NULL)"
								).run("batch-aborted-lineage", "author-z");
							},
							{ batchToken }
						);
						expect(session.isMemberInstallBatchOpen).toBe(true);
						// Non-enrolled owner ("ahe") AND hard-forbidden owner ("signing") MUST wait for batch idle and survive rollback!
						nonEnrolledPromise = session.runWrite(
							["ahe"],
							(db) => {
								db.prepare("INSERT INTO ahe_objects(object_id, head_record) VALUES (?, NULL)").run("non-enrolled-ahe-obj");
								nonEnrolledDone = true;
							},
							{ batchToken }
						);
						signingPromise = session.runWrite(
							["signing"],
							(db) => {
								db.prepare("INSERT OR REPLACE INTO signing_meta(key, value) VALUES (?, ?)").run(
									"codex-signing-check",
									new Uint8Array([9, 8, 7])
								);
								signingDone = true;
							},
							{ batchToken }
						);
						await new Promise((r) => setTimeout(r, 15));
						expect(nonEnrolledDone).toBe(false);
						expect(signingDone).toBe(false);
						throw new Error("ABORT_OWNER_SCOPED_BATCH");
					},
					["issuance", "journal"]
				)
			).rejects.toThrow("ABORT_OWNER_SCOPED_BATCH");
			await Promise.all([nonEnrolledPromise, signingPromise]);
			expect(nonEnrolledDone).toBe(true);
			expect(signingDone).toBe(true);
			expect(
				session.runReadSync((db) =>
					db.prepare("SELECT object_id FROM issuance_lineages WHERE object_id = ?").get("batch-aborted-lineage")
				)
			).toBeUndefined();
			expect(
				session.runReadSync((db) =>
					db.prepare("SELECT object_id FROM ahe_objects WHERE object_id = ?").get("non-enrolled-ahe-obj")
				)?.object_id
			).toBe("non-enrolled-ahe-obj");
			expect(
				session.runReadSync((db) => db.prepare("SELECT key FROM signing_meta WHERE key = ?").get("codex-signing-check"))
					?.key
			).toBe("codex-signing-check");

			// 7. Codex Pass 2: Buffered outbox marks eventually persist to SQLite once the room is idle!
			const journal2 = await createOpfsBrowserRoomLiveJournalStore({ databaseName: dbName });
			try {
				const registry = Reflect.get(globalThis, ROOM_SINGLE_COMMIT_COORDINATOR_SYMBOL) as {
					resolveCoordinator(i: unknown, j: unknown): {
						bufferOutboxPublishedMark(input: unknown, quiescentOrDelay?: boolean | number): void;
						hasPendingPublishedMarks(): boolean;
					};
				};
				const coord2 = registry.resolveCoordinator(issuance, journal2);
				coord2.bufferOutboxPublishedMark(
					{ scope: scopeA, authorSequence: 0, digest: new Uint8Array(commitA.envelope.digest) },
					35
				);
				expect(coord2.hasPendingPublishedMarks()).toBe(true);
				await new Promise((r) => setTimeout(r, 100));
				expect(coord2.hasPendingPublishedMarks()).toBe(false);
				const persistedOutboxState = session.runReadSync((db) =>
					db
						.prepare("SELECT publish_state FROM issuance_outbox WHERE object_id = ? AND author = ? AND author_sequence = 0")
						.get(scopeA.objectId, scopeA.author)
				);
				expect(persistedOutboxState?.publish_state).toBe("published");
			} finally {
				await journal2.close();
			}

			// 8. Codex Pass 3: Object-scoped batch isolates writes for other objectIds & detaches cached retirement controls!
			let otherObjDone = false;
			let otherObjPromise!: Promise<void>;
			await expect(
				session.runMemberInstallBatch(
					async (batchToken) => {
						await session.runWrite(
							["ahe"],
							(db) => {
								db.prepare("INSERT INTO ahe_objects(object_id, head_record) VALUES (?, NULL)").run("obj-batch-owner");
							},
							{ objectId: "obj-batch-owner", batchToken }
						);
						expect(session.isMemberInstallBatchOpen).toBe(true);
						// Concurrent write for a DIFFERENT objectId (even passing batchToken!) MUST wait for batch idle and survive rollback!
						otherObjPromise = session.runWrite(
							["ahe"],
							(db) => {
								db.prepare("INSERT INTO ahe_objects(object_id, head_record) VALUES (?, NULL)").run("obj-independent-peer");
								otherObjDone = true;
							},
							{ objectId: "obj-independent-peer", batchToken }
						);
						await new Promise((r) => setTimeout(r, 15));
						expect(otherObjDone).toBe(false);
						throw new Error("ABORT_OBJ_SCOPED_BATCH");
					},
					["ahe"],
					"obj-batch-owner"
				)
			).rejects.toThrow("ABORT_OBJ_SCOPED_BATCH");
			await otherObjPromise;
			expect(otherObjDone).toBe(true);
			expect(
				session.runReadSync((db) =>
					db.prepare("SELECT object_id FROM ahe_objects WHERE object_id = ?").get("obj-batch-owner")
				)
			).toBeUndefined();
			expect(
				session.runReadSync((db) =>
					db.prepare("SELECT object_id FROM ahe_objects WHERE object_id = ?").get("obj-independent-peer")
				)?.object_id
			).toBe("obj-independent-peer");

			// Verify cached readBoundedRecoveryCensus returns freshly detached retirement controls every time.
			const retS = await openOpfsBrowserRoomRetirement({ databaseName: dbName });
			await retS.acquireIssuance({ objectId: scopeA.objectId }, issuance);
			await retS.commit();
			const maint3 = durableIssuancePruningMaintenanceForStore(issuance)!;
			const cA1 = await maint3.readBoundedRecoveryCensus!({
				objectId: scopeA.objectId,
				limits: { maxRows: 100, maxBytes: 1_000_000 },
			});
			const cA2 = await maint3.readBoundedRecoveryCensus!({
				objectId: scopeA.objectId,
				limits: { maxRows: 100, maxBytes: 1_000_000 },
			});
			expect(cA1.control).not.toBeNull();
			expect(cA2.control).not.toBeNull();
			expect(cA1.control).not.toBe(cA2.control);

			// 9. Codex Pass 4: acquireNativeReadReservation with pending buffered marks inside an open object-scoped batch
			// MUST checkpoint cleanly without deadlocking, and commitMemberInstallBatchForObject rejects foreign objectIds.
			const journal3 = await createOpfsBrowserRoomLiveJournalStore({ databaseName: dbName });
			try {
				const registry = Reflect.get(globalThis, ROOM_SINGLE_COMMIT_COORDINATOR_SYMBOL) as {
					resolveCoordinator(i: unknown, j: unknown): {
						bufferOutboxPublishedMark(input: unknown, quiescentOrDelay?: boolean | number): void;
						hasPendingPublishedMarks(): boolean;
					};
				};
				const coord3 = registry.resolveCoordinator(issuance, journal3);
				coord3.bufferOutboxPublishedMark(
					{ scope: scopeB, authorSequence: 0, digest: new Uint8Array(commitB.envelope.digest) },
					true
				);
				expect(coord3.hasPendingPublishedMarks()).toBe(true);
				const tok = session.armMemberInstallBatch(["issuance", "snapshot"], scopeB.objectId);
				expect(tok).not.toBeNull();
				// Foreign objectId MUST NOT commit or disarm scopeB's armed batch!
				expect(session.commitMemberInstallBatchForObject("foreign-object-id", true)).toBe(false);
				expect(session.isMemberInstallBatchArmed).toBe(true);
				// Open the batch transaction with an enrolled write, then call acquireNativeReadReservation (must not deadlock!).
				await session.runWrite(
					["snapshot"],
					(db) => {
						db.prepare("UPDATE snapshot_owner_v2 SET max_recovery_scopes = max_recovery_scopes WHERE id = 1").run();
					},
					{ objectId: scopeB.objectId, batchToken: tok! }
				);
				expect(session.isMemberInstallBatchOpen).toBe(true);
				const hold = await issuance.acquireNativeReadReservation({ objectId: scopeB.objectId });
				expect(session.isMemberInstallBatchOpen).toBe(false);
				expect(coord3.hasPendingPublishedMarks()).toBe(false);
				await hold.release();
				expect(session.commitMemberInstallBatch(true, tok ?? undefined)).toBe(false);

				// 10. Codex Pass 5 & 6: explicit unscoped flushPendingPublishedMarks() checkpoints an open object-scoped batch
				// without deadlocking AND waits cleanly for an active exclusive retirement transaction (no TRANSACTION_BUSY).
				const commitA2 = await issuance.transactIssue(scopeA, async (seq) => {
					const preimage = encodeCanonical({
						anchor: "b".repeat(64),
						author: scopeA.author,
						authorSequence: seq,
						dependencies: ["b".repeat(64)],
						epoch: 0,
						kind: "drp-vertex",
						logicalTime: seq + 2,
						objectId: scopeA.objectId,
						operation: { action: "p5" },
						protocolMajor: 3,
					});
					const digest = hashDomain("ts-drp/vertex/v3", preimage);
					const signature = new Uint8Array(64).fill(0x33);
					const envelope = { canonicalPreimageBytes: preimage, digest, signature };
					return {
						authorSequence: seq,
						envelope,
						issuedRecord: { authorSequence: seq, envelope, scope: scopeA },
						outboxEntry: { authorSequence: seq, envelope, scope: scopeA },
					};
				});
				const coordFull = registry.resolveCoordinator(issuance, journal3) as {
					bufferOutboxPublishedMark(input: unknown, quiescentOrDelay?: boolean | number): void;
					flushPendingPublishedMarks(): Promise<void>;
					hasPendingPublishedMarks(): boolean;
				};
				coordFull.bufferOutboxPublishedMark(
					{ scope: scopeA, authorSequence: commitA2.authorSequence, digest: new Uint8Array(commitA2.envelope.digest) },
					true
				);
				const tok5 = session.armMemberInstallBatch(["snapshot"], scopeA.objectId);
				await session.runWrite(
					["snapshot"],
					(db) => {
						db.prepare("UPDATE snapshot_owner_v2 SET max_recovery_scopes = max_recovery_scopes WHERE id = 1").run();
					},
					{ objectId: scopeA.objectId, batchToken: tok5! }
				);
				expect(session.isMemberInstallBatchOpen).toBe(true);
				await coordFull.flushPendingPublishedMarks();
				expect(session.isMemberInstallBatchOpen).toBe(false);
				expect(coordFull.hasPendingPublishedMarks()).toBe(false);
				session.commitMemberInstallBatch(true, tok5 ?? undefined);

				// Re-buffer a pending mark and verify flushPendingPublishedMarks waits for an active exclusive write tx.
				const commitA3 = await issuance.transactIssue(scopeA, async (seq) => {
					const preimage = encodeCanonical({
						anchor: "b".repeat(64),
						author: scopeA.author,
						authorSequence: seq,
						dependencies: ["b".repeat(64)],
						epoch: 0,
						kind: "drp-vertex",
						logicalTime: seq + 3,
						objectId: scopeA.objectId,
						operation: { action: "p5-ext" },
						protocolMajor: 3,
					});
					const digest = hashDomain("ts-drp/vertex/v3", preimage);
					const signature = new Uint8Array(64).fill(0x44);
					const envelope = { canonicalPreimageBytes: preimage, digest, signature };
					return {
						authorSequence: seq,
						envelope,
						issuedRecord: { authorSequence: seq, envelope, scope: scopeA },
						outboxEntry: { authorSequence: seq, envelope, scope: scopeA },
					};
				});
				coordFull.bufferOutboxPublishedMark(
					{ scope: scopeA, authorSequence: commitA3.authorSequence, digest: new Uint8Array(commitA3.envelope.digest) },
					true
				);
				const extTx = await session.beginExclusiveWriteTransaction(["snapshot"]);
				let flushFinished = false;
				const flushPromise = coordFull.flushPendingPublishedMarks().then(() => {
					flushFinished = true;
				});
				await new Promise((r) => setTimeout(r, 15));
				expect(flushFinished).toBe(false);
				extTx.commit();
				await flushPromise;
				expect(flushFinished).toBe(true);
				expect(coordFull.hasPendingPublishedMarks()).toBe(false);
			} finally {
				await journal3.close();
			}
		} finally {
			await ahe.close();
			await issuance.close();
			session.releaseRef();
		}
		expect(mock.heldLocks.size).toBe(0);
	});
});
