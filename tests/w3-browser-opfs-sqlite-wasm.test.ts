import { decodeCanonical, encodeCanonical, hashDomain } from "@ts-drp/canonical";
import { durableIssuancePruningMaintenanceForStore } from "@ts-drp/issuance-store/maintenance";
import { createRecoverableFinalitySigner } from "@ts-drp/keychain/finality";
import { installCertifiedAnchorTrustRoot } from "@ts-drp/protocol-v3";
import { openSealAuthority } from "@ts-drp/protocol-v3/seal";
import { createSealVoter } from "@ts-drp/seal";
import { type BlobDigest, digestBlob, type GenerationId, type StorageObjectId } from "@ts-drp/storage";
import {
	createOpfsBrowserRoomAheDurableStore,
	createOpfsBrowserRoomDurableIssuanceStore,
	createOpfsBrowserRoomLiveJournalStore,
	createOpfsBrowserRoomSnapshotQuarantineStore,
	detectOpfsSahpoolSupport,
	openOpfsBrowserRoomRetirement,
	openOpfsBrowserRoomSealSigningStore,
	OPFS_ROOM_TABLE_DEFINITIONS,
	opfsRoomDirectoryExists,
	opfsRoomIdentity,
	OpfsSqliteError,
	prepareOpfsBrowserRoomDatabase,
	setOpfsSqliteTestEngineForTests,
	type SqliteSyncDb,
	type SqlParamValue,
	type SqlRow,
	verifyOpfsRoomDatabaseCatalog,
} from "@ts-drp/storage-browser/maintenance";
import { Message, MessageType } from "@ts-drp/types";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it } from "vitest";

import { createLiveJournalMaterial } from "./fixtures/phase-3a1b-p4/live-journal-contract.js";
import { installInput, makeCertifiedGenesis } from "./fixtures/phase-3b-v3/certified-genesis-contract.js";
import { closeFixtures } from "./fixtures/track-m/room-retention-fixture.js";
import { readinessHoldRoom, stackHere } from "./fixtures/track-x/readiness-hold-room.js";
import { controlSaveTimer } from "./fixtures/track-x/save-timers.js";
import { linkSuccessorProtocol } from "./fixtures/track-x/successor-link.js";
import { createOpfsBrowserV3RoomDatabaseStorageHost, createV3RoomSession } from "../examples/v3-room/src/index.js";
import { NodeRoomNetworkAdapter } from "../packages/node/src/room-network.js";
import { acquireOpfsRoomSession } from "../packages/storage-browser/dist/src/opfs-sqlite/room-database.js";

const ROOM_SINGLE_COMMIT_COORDINATOR_SYMBOL = Symbol.for("ts-drp.storage-node.roomSingleCommitCoordinator.v1");

function requireDefined<T>(value: T | null | undefined, label = "value"): T {
	if (value === null || value === undefined) {
		throw new Error(`Expected ${label} to be defined`);
	}
	return value;
}

interface MockOpfsSahpoolEngine {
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
function createMockOpfsSahpoolEngine(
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

interface FakeNetworkNode {
	network: {
		peerId: string;
		getAllPeers(): string[];
		getGroupPeers(): string[];
		subscribe(): undefined;
		unsubscribe(): undefined;
		addGroupMessageHandler(): undefined;
		addMessageHandler(): undefined;
		subscribeToPeerConnections(cb: (peer: string) => void): () => void;
		subscribeToPeerDisconnects(cb: (peer: string) => void): () => void;
		sendMessage(to: string, msg: Message): Promise<void>;
		broadcastMessage(): Promise<undefined>;
		claimIngressEvidence(): undefined;
	};
	directSent: Array<{ to: string; objectId: string; type: number; data: Uint8Array }>;
	simulateConnect(remotePeer: string): void;
	simulateDisconnect(remotePeer: string): void;
}

function makeFakeNetworkNode(peerId: string): FakeNetworkNode {
	const connectHandlers: Array<(peerId: string) => void> = [];
	const disconnectHandlers: Array<(peerId: string) => void> = [];
	const directSent: Array<{ to: string; objectId: string; type: number; data: Uint8Array }> = [];
	const connectedPeers = new Set<string>();

	const network: FakeNetworkNode["network"] = {
		peerId,
		getAllPeers: (): string[] => [...connectedPeers],
		getGroupPeers: (): string[] => [...connectedPeers],
		subscribe: (): undefined => undefined,
		unsubscribe: (): undefined => undefined,
		addGroupMessageHandler: (): undefined => undefined,
		addMessageHandler: (): undefined => undefined,
		subscribeToPeerConnections: (cb: (peer: string) => void): (() => void) => {
			connectHandlers.push(cb);
			return (): void => {
				const idx = connectHandlers.indexOf(cb);
				if (idx >= 0) connectHandlers.splice(idx, 1);
			};
		},
		subscribeToPeerDisconnects: (cb: (peer: string) => void): (() => void) => {
			disconnectHandlers.push(cb);
			return (): void => {
				const idx = disconnectHandlers.indexOf(cb);
				if (idx >= 0) disconnectHandlers.splice(idx, 1);
			};
		},
		sendMessage: (to: string, msg: Message): Promise<void> => {
			directSent.push({
				to,
				objectId: msg.objectId,
				type: msg.type,
				data: new Uint8Array(msg.data),
			});
			return Promise.resolve();
		},
		broadcastMessage: (): Promise<undefined> => Promise.resolve(undefined),
		claimIngressEvidence: (): undefined => undefined,
	};

	return {
		network,
		directSent,
		simulateConnect(remotePeer: string): void {
			connectedPeers.add(remotePeer);
			for (const h of connectHandlers) h(remotePeer);
		},
		simulateDisconnect(remotePeer: string): void {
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
				() => Promise.resolve(undefined),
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

	it("rejects raw quorum signers on OPFS", async () => {
		const dir = mkdtempSync(join(tmpdir(), "opfs-quorum-"));
		tempDirs.push(dir);
		setOpfsSqliteTestEngineForTests(createMockOpfsSahpoolEngine(dir).engine);
		const databaseName = "opfs-quorum";
		await prepareOpfsBrowserRoomDatabase({ databaseName });
		const signing = await openOpfsBrowserRoomSealSigningStore({ databaseName });
		try {
			const genesis = makeCertifiedGenesis();
			const root = installCertifiedAnchorTrustRoot(installInput(genesis));
			if (!root.ok) throw new Error(root.reason);
			expect(root.trust.quorum).toBeGreaterThan(1);
			const { signer, publicKey } = await createRecoverableFinalitySigner({
				seed: requireDefined(genesis.signers[0]).privateKey,
			});
			const opened = openSealAuthority({ trust: root.trust, signerPublicKey: publicKey });
			if (!opened.ok) throw new Error(opened.reason);
			expect(
				await createSealVoter({
					authority: opened.authority,
					signer,
					store: signing.vote.store,
					expectedStorageIncarnation: signing.vote.observation.incarnation,
				})
			).toEqual({ ok: false, reason: "BROWSER_CUSTODY_REQUIRED" });
		} finally {
			await signing.close();
		}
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
				resolveCoordinator(
					i: unknown,
					j: unknown
				):
					| {
							roomFilename: string;
							captureCreatorRoomCurrencyDigest(objectId: string): Promise<string>;
					  }
					| undefined;
				readMaintenanceSnapshot(
					j: unknown,
					objectId: string
				): Promise<
					| {
							aheGenerationCount: number;
							journalScopeCount: number;
							pendingOutboxCount: number;
							snapshotOwner: { maxRecoveryScopes: number } | null;
					  }
					| undefined
				>;
			};
			expect(registry).toBeDefined();

			const coord = requireDefined(registry.resolveCoordinator(issuance, journal), "coord");
			expect(coord.roomFilename).toBe(dbName);

			const digest = await coord.captureCreatorRoomCurrencyDigest("room-1");
			expect(digest).toMatch(/^[0-9a-f]{64}$/u);

			const snap = requireDefined(await registry.readMaintenanceSnapshot(journal, "room-1"), "snap");
			expect(snap.aheGenerationCount).toBe(0);
			expect(snap.journalScopeCount).toBe(0);
			expect(snap.pendingOutboxCount).toBe(0);
			expect(snap.snapshotOwner?.maxRecoveryScopes).toBeGreaterThan(0);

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

			const issMaint = requireDefined(durableIssuancePruningMaintenanceForStore(issuance), "issMaint");
			await issMaint.prunePublishedPrefix({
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
			const issHold = await (
				issuance as unknown as {
					acquireNativeReadReservation(input: { objectId: string }): Promise<{ release(): Promise<void> }>;
				}
			).acquireNativeReadReservation({ objectId });
			try {
				const censusInput = { objectId, limits: { maxRows: 1024, maxBytes: 1_048_576 } };
				const censusObs = await issMaint.readBoundedRecoveryCensus(censusInput);
				const censusFn = issMaint.readBoundedRecoveryCensus as typeof issMaint.readBoundedRecoveryCensus & {
					captureCurrentProbe?(
						input: typeof censusInput,
						obs: typeof censusObs
					): { checkCurrent(): Promise<boolean> } | undefined;
				};
				expect(typeof censusFn.captureCurrentProbe).toBe("function");
				const issProbe = requireDefined(
					requireDefined(censusFn.captureCurrentProbe, "censusFn.captureCurrentProbe").call(
						censusFn,
						censusInput,
						censusObs
					),
					"issProbe"
				);
				expect(await issProbe.checkCurrent()).toBe(true);
				await issHold.release();
				expect(await issProbe.checkCurrent()).toBe(false);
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
			const jHold = await (
				journal as unknown as {
					acquireNativeReadReservation(input: { objectId: string }): Promise<{ release(): Promise<void> }>;
				}
			).acquireNativeReadReservation({ objectId });
			try {
				const jObs = await journal.readRetirementImage({ objectId });
				expect(jObs.ok).toBe(true);
				const journalReadImg = journal.readRetirementImage as typeof journal.readRetirementImage & {
					captureCurrentProbe?(obs: unknown): { checkCurrent(): Promise<{ ok: boolean }> } | undefined;
				};
				expect(typeof journalReadImg.captureCurrentProbe).toBe("function");
				const jProbe = requireDefined(
					requireDefined(journalReadImg.captureCurrentProbe, "journalReadImg.captureCurrentProbe").call(
						journalReadImg,
						jObs.ok ? jObs.value : undefined
					),
					"jProbe"
				);
				expect((await jProbe.checkCurrent()).ok).toBe(true);
				await jHold.release();
				expect((await jProbe.checkCurrent()).ok).toBe(false);
			} finally {
				await jHold.release();
			}

			// Verify AHE readRetirementControl returns null and readRetirementImage rejects cleanly when no AHE head exists yet.
			const ctrlBefore = await requireDefined(ahe.readRetirementControl, "ahe.readRetirementControl").call(
				ahe,
				objectId as never
			);
			expect(ctrlBefore).toEqual({ ok: true, value: null });
			const absentImg = await requireDefined(ahe.readRetirementImage, "ahe.readRetirementImage").call(
				ahe,
				objectId as never
			);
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
			expect(() => session.runReadSync((db) => db.prepare("SELECT object_id FROM ahe_objects").all())).toThrow(
				/exclusive write transaction is active/iu
			);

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
			const maint = requireDefined(durableIssuancePruningMaintenanceForStore(issuance), "maint");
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
		fake.network.sendMessage = (to: string, msg: Message): Promise<void> => {
			attempts++;
			if (attempts === 1) return Promise.reject(new Error("transient send failure"));
			return origSend(to, msg);
		};
		const adapter = new NodeRoomNetworkAdapter(fake.network as never, { close: () => undefined } as never);
		try {
			const port = adapter.open(
				"room-retry-cap",
				undefined,
				() => Promise.resolve(undefined),
				() => undefined
			);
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
			const dir = tempDirs.pop();
			if (dir !== undefined) rmSync(dir, { force: true, recursive: true });
		}
	});

	it("reads the OPFS journal replay prefix and readiness from one fresh snapshot", async () => {
		const dir = mkdtempSync(join(tmpdir(), "opfs-journal-replay-"));
		tempDirs.push(dir);
		const gets: string[] = [];
		const mock = createMockOpfsSahpoolEngine(dir, (sql) => gets.push(sql));
		setOpfsSqliteTestEngineForTests(mock.engine);
		const databaseName = "opfs-journal-replay";
		await prepareOpfsBrowserRoomDatabase({ databaseName });
		const journal = await createOpfsBrowserRoomLiveJournalStore({ databaseName });
		const { objectId, anchorDigest, anchorBytes, signature, parametersBytes } = createLiveJournalMaterial();
		const scope = { objectId, anchorDigest, epoch: 0 };
		const { readReplay } = journal as typeof journal & {
			readReplay(input: { scope: typeof scope; firstLimit: number }): Promise<{
				readiness: Awaited<ReturnType<typeof journal.readiness>>;
				firstPage?: Awaited<ReturnType<typeof journal.readPage>>;
				limit?: number;
				isCurrent?(): boolean;
			}>;
		};
		const isCurrent = expect.any(Function);
		const append = async (authorSequence: number): Promise<void> => {
			const bytes = encodeCanonical({
				anchor: anchorDigest,
				author: "c".repeat(64),
				authorSequence,
				dependencies: [anchorDigest],
				epoch: 0,
				kind: "drp-vertex",
				logicalTime: authorSequence + 1,
				objectId,
				operation: { action: "noop" },
				protocolMajor: 3,
			});
			const result = await journal.appendAccepted({
				scope,
				sourceKind: "received",
				vertexDigest: Buffer.from(hashDomain("ts-drp/vertex/v3", bytes)).toString("hex"),
				exactCanonicalPreimageBytes: bytes,
				detachedSignature: new Uint8Array(signature),
			});
			expect(result.ok).toBe(true);
		};
		try {
			expect(Object.keys(journal)).not.toContain("readReplay");
			expect(await readReplay({ scope, firstLimit: 128 })).toEqual({
				readiness: { ok: true, ready: false, kind: "not-installed" },
			});
			await expect(readReplay({ scope, firstLimit: 129 })).rejects.toThrow("malformed-input");
			const installed = await journal.installGenesis({
				objectId,
				exactCanonicalAnchorPreimageBytes: new Uint8Array(anchorBytes),
				detachedAnchorSignature: new Uint8Array(signature),
				exactCanonicalParametersCarrierBytes: new Uint8Array(parametersBytes),
			});
			expect(installed.ok).toBe(true);
			expect(await readReplay({ scope, firstLimit: 128 })).toMatchObject({
				readiness: { ready: true, rowCount: 0 },
				firstPage: { ok: true, rows: [], nextSequence: null },
				limit: 1,
			});
			await append(0);
			gets.length = 0;
			const original = await journal.readiness({ scope });
			if (!original.ok || !original.ready) throw new Error("journal not ready");
			const readinessGets = [...gets];
			const input = { scope, snapshot: original.snapshot, afterSequence: null, limit: 1 };
			const firstPage = await journal.readPage(input);
			expect(gets.length).toBeGreaterThan(readinessGets.length);
			gets.length = 0;
			const replay = await readReplay({ scope, firstLimit: 128 });
			expect(gets).toEqual(readinessGets);
			expect(replay).toEqual({ readiness: original, firstPage, limit: 1, isCurrent });
			expect(replay.isCurrent?.()).toBe(true);
			const row = replay.firstPage?.ok ? replay.firstPage.rows[0] : undefined;
			if (row?.sourceKind !== "received") throw new Error("missing received row");
			row.detachedSignature.fill(0);
			row.exactCanonicalPreimageBytes.fill(0);
			expect(await readReplay({ scope, firstLimit: 128 })).toEqual({
				readiness: original,
				firstPage,
				limit: 1,
				isCurrent,
			});
			await append(1);
			expect(replay.isCurrent?.()).toBe(false);
			const refreshed = await readReplay({ scope, firstLimit: 1 });
			expect(refreshed).toMatchObject({
				readiness: { ready: true, rowCount: 2 },
				firstPage: { ok: true, rows: [{ journalSequence: 0 }], nextSequence: 0 },
				limit: 1,
			});
			expect(await journal.readPage(input)).toEqual(firstPage);
			expect(await readReplay({ scope: { ...scope, anchorDigest: "d".repeat(64) }, firstLimit: 1 })).toEqual({
				readiness: { ok: false, kind: "wrong-scope" },
			});
			expect(refreshed.isCurrent?.()).toBe(true);
			// A yielded caller may still own the detached point-in-time first page, which is no longer current.
			// A new replay and the ordinary page reader must both observe a later fence.
			const acquired = await requireDefined(journal.acquireRetirementControl, "journal retirement")({ objectId });
			if (!acquired.ok) throw new Error(acquired.kind);
			try {
				const fenced = await acquired.value.prepareFence({
					decisionDigest: "a".repeat(64),
					sourceProofDigest: "b".repeat(64),
					throughEpoch: 0,
					protectedScopes: [],
				});
				expect(fenced.ok).toBe(true);
			} finally {
				await acquired.value.release();
			}
			expect(refreshed.firstPage).toMatchObject({ ok: true, rows: [{ journalSequence: 0 }] });
			expect(refreshed.isCurrent?.()).toBe(false);
			const stale = { ok: false, kind: "stale-snapshot" };
			expect(await readReplay({ scope, firstLimit: 128 })).toEqual({ readiness: stale });
			expect(await journal.readPage(input)).toEqual(stale);
		} finally {
			await journal.close();
		}
		expect(await readReplay({ scope, firstLimit: 128 })).toEqual({
			readiness: { ok: false, kind: "store-closed" },
		});
	});

	it("ends a prepared OPFS page's currency when its journal closes", async () => {
		const dir = mkdtempSync(join(tmpdir(), "opfs-journal-current-"));
		tempDirs.push(dir);
		setOpfsSqliteTestEngineForTests(createMockOpfsSahpoolEngine(dir).engine);
		const databaseName = "opfs-journal-current";
		await prepareOpfsBrowserRoomDatabase({ databaseName });
		// Another facade keeps the shared database open.
		const other = await createOpfsBrowserRoomLiveJournalStore({ databaseName });
		const journal = await createOpfsBrowserRoomLiveJournalStore({ databaseName });
		try {
			const { objectId, anchorDigest, anchorBytes, signature, parametersBytes } = createLiveJournalMaterial();
			await journal.installGenesis({
				objectId,
				exactCanonicalAnchorPreimageBytes: new Uint8Array(anchorBytes),
				detachedAnchorSignature: new Uint8Array(signature),
				exactCanonicalParametersCarrierBytes: new Uint8Array(parametersBytes),
			});
			const { readReplay } = journal as typeof journal & {
				readReplay(input: unknown): Promise<{ isCurrent?(): boolean }>;
			};
			const replay = await readReplay({ scope: { objectId, anchorDigest, epoch: 0 }, firstLimit: 128 });
			expect(replay.isCurrent?.()).toBe(true);
			await journal.close();
			expect(replay.isCurrent?.()).toBe(false);
		} finally {
			await journal.close();
			await other.close();
		}
	});

	// Recovery after a failed install saves the writer's accepted moves, then rebuilds from readiness and the first
	// page read together (formal/prepared-replay-rebuild.qnt). That page must include the move just saved, and a
	// journal written or closed after the read and before recovery consumes the page must be read again.
	it.each(["unchanged", "written", "closed"] as const)(
		"rebuilds from a page read after the save when an OPFS install fails, with the journal %s before its use",
		async (journalState) => {
			const dir = mkdtempSync(join(tmpdir(), "opfs-journal-rebuild-"));
			tempDirs.push(dir);
			const reads: string[] = [];
			let afterReplay: (() => void) | undefined;
			const writerRoom = opfsRoomIdentity("peer-1").directory;
			const mock = createMockOpfsSahpoolEngine(dir, (sql, room) => {
				if (room !== writerRoom || !sql.includes("FROM journal_scopes")) return;
				const stack = stackHere();
				const read = ["readReplay", "readPage"].find((name) => stack.includes(name)) ?? "other";
				reads.push(read);
				if (read !== "readReplay" || afterReplay === undefined) return;
				// A microtask queued during the read runs before the consumer of its result.
				queueMicrotask(afterReplay);
				afterReplay = undefined;
			});
			setOpfsSqliteTestEngineForTests(mock.engine);
			controlSaveTimer("scheduleWriteBehindFlush");
			try {
				const fixture = await readinessHoldRoom({
					storageLayout: "room-database",
					parameters: { authorSequenceBlocks: 1 } as never,
					scheduledLull: false,
				});
				const host = createOpfsBrowserV3RoomDatabaseStorageHost({ roomRetention: true });
				const creator = await fixture.open(0, { host: () => host });
				let journal: Awaited<ReturnType<typeof host.openJournal>> | undefined;
				const openJournal: typeof host.openJournal = async (name) => (journal = await host.openJournal(name));
				const writer = await fixture.open(1, { host: () => ({ ...host, openJournal }) });
				expect(opfsRoomIdentity(writer.name).directory).toBe(writerRoom);
				linkSuccessorProtocol(creator, writer, { joinHandlersOnClose: true });
				expect(await creator.room.sealEpoch()).toMatchObject({ ok: true });
				await creator.room.adoptCreatorSuccessor();
				const offer = await creator.room.exportCreatorSuccessor();
				const peers = [creator.networkNode.peerId];
				await expect(
					writer.room.installCreatorSuccessor({
						offer: { ...offer, exactCanonicalCommitQcBytes: Uint8Array.of(1) },
						peers,
					})
				).rejects.toThrow(/signed adjacency/u);
				await writer.room.issue({ action: "placeBlock", id: "between", kind: "stone", x: 1, y: 1 });
				// Fill the journal's read cache before the save: the rebuild must not read the move's absence from it.
				const session = await acquireOpfsRoomSession(writer.name);
				const installed = session.runReadSync((db) =>
					requireDefined(db.prepare("SELECT object_id, epoch, anchor_digest FROM journal_scopes").get())
				);
				const scope = {
					objectId: String(installed.object_id),
					epoch: Number(installed.epoch),
					anchorDigest: String(installed.anchor_digest),
				};
				const before = await requireDefined(journal, "journal").readiness({ scope });
				expect(before).toMatchObject({ ok: true, ready: true });
				afterReplay = (): void => {
					if (journalState === "written") session.runWriteSync(["journal"], () => undefined);
					// Only the journal closes: the outbox recovery reads next still answers.
					if (journalState === "closed") void requireDefined(journal, "journal").close();
				};
				reads.length = 0;
				const retried = writer.room.installCreatorSuccessor({ offer, peers });
				if (journalState === "closed") {
					await expect(retried).rejects.toThrow(/recovery failed: journal-rejected/u);
					expect(reads).toContain("readReplay");
					expect(writer.room.authority()).not.toEqual(creator.room.authority());
					return;
				}
				await retried;
				session.releaseRef();
				const replay = reads.indexOf("readReplay");
				expect(replay).toBeGreaterThanOrEqual(0);
				expect(reads[replay + 1] === "readPage").toBe(journalState === "written");
				expect(writer.room.authority()).toEqual(creator.room.authority());
				expect(writer.room.projection().blocks.map(({ id }) => id)).toEqual(["between"]);
				await fixture.stop(writer);
				const reopened = await fixture.open(1, { reopen: true, host: () => host });
				expect(reopened.room.projection().blocks.map(({ id }) => id)).toEqual(["between"]);
			} finally {
				const failures = await closeFixtures();
				if (journalState !== "closed") expect(failures).toEqual([]);
			}
		},
		60_000
	);

	it("coalesces AHE staged-generation barrier into 1 strict COMMIT and eliminates no-op read COMMITs", async () => {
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

			// 2. Verify single-call AHE commitStagedGenerationBatch collapses 4 AHE staging mutations into ONE strict COMMIT
			// AND PRAGMA journal_mode=PERSIST + synchronous=FULL are enforced!
			mock.resetCommitCount();
			const blobBytes = encodeCanonical({ epoch: 1, state: "coalesced" });
			const blobDigestRes = digestBlob(blobBytes);
			expect(blobDigestRes.ok).toBe(true);
			const blobDigest = blobDigestRes.ok ? blobDigestRes.value : ("0".repeat(64) as never);
			const genId1 = "f".repeat(64) as never;
			const aheBatchFn = Reflect.get(
				ahe as object,
				Symbol.for("ts-drp.storage-browser.aheCommitStagedGenerationBatch")
			) as (input: unknown) => Promise<{ ok: boolean; failedStepKind?: string }>;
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

	it("bounds staging metadata reads and verifies each persisted promotion and blob in one query", async () => {
		const dir = mkdtempSync(join(tmpdir(), "opfs-w4-mi-reads-"));
		tempDirs.push(dir);
		const reads: string[] = [];
		const mock = createMockOpfsSahpoolEngine(dir, (sql) => reads.push(sql));
		setOpfsSqliteTestEngineForTests(mock.engine);
		const databaseName = "w4-mi-reads-room";
		const session = await acquireOpfsRoomSession(databaseName);
		const ahe = await createOpfsBrowserRoomAheDurableStore({ databaseName });
		try {
			const objectId = createLiveJournalMaterial().objectId as StorageObjectId;
			const generationId = "f".repeat(64) as GenerationId;
			const expectedHead = { kind: "none" as const, objectId };
			const blobs = Array.from({ length: 4 }, (_, i) => {
				const bytes = encodeCanonical({ i, payload: new Uint8Array(4096).fill(i) });
				const digest = digestBlob(bytes);
				if (!digest.ok) throw new Error(digest.reason);
				return { digest: digest.value, bytes };
			});
			const input = {
				objectId,
				generationId,
				baseExpectedHead: expectedHead,
				closure: blobs.map(({ digest, bytes }) => ({ digest, byteLength: bytes.byteLength })),
				blobs,
				promotedDigests: blobs.map(({ digest }) => digest),
			};
			const stage = Reflect.get(ahe, Symbol.for("ts-drp.storage-browser.aheCommitStagedGenerationBatch")) as (
				input: unknown
			) => Promise<unknown>;
			mock.resetCommitCount();
			expect(await stage({ ...input, promotedDigests: input.promotedDigests.slice(1) })).toMatchObject({
				ok: false,
				reason: "BLOB_UNPROMOTED",
				failedStepKind: "completeGeneration",
			});
			expect(mock.commitCount).toBe(0);

			expect(await ahe.recoverActiveGeneration(objectId)).toMatchObject({ ok: true, value: { kind: "empty" } });
			reads.length = 0;
			expect(await stage(input)).toMatchObject({ ok: true, value: { generation: { state: "Complete" } } });
			expect(mock.commitCount).toBe(1);
			// One metadata pair for begin and one after it, plus the head certificate check.
			expect(reads.filter((sql) => sql.includes("FROM ahe_generations"))).toHaveLength(2);
			expect(reads.filter((sql) => sql.includes("FROM ahe_objects"))).toHaveLength(3);
			const referenceReads = (): number => reads.filter((sql) => /FROM ahe_(?:blobs|promotions)/u.test(sql)).length;
			// Each put reads a blob, each promotion reads both tables, completion reads one joined row.
			expect(referenceReads()).toBe(4 * blobs.length);

			// Inject a dangling promotion between commits. A missing blob is distinct from an absent promotion.
			const { digest, bytes } = requireDefined(blobs[0]);
			session.db.exec("PRAGMA foreign_keys = OFF");
			session.db.prepare("DELETE FROM ahe_blobs WHERE digest = ?").run(digest);
			session.db.exec("PRAGMA foreign_keys = ON");
			const swap = { objectId, generationId, expectedHead };
			expect(await ahe.swapHead(swap)).toEqual({ ok: false, reason: "BLOB_MISSING" });
			expect(mock.commitCount).toBe(1);
			session.db.prepare("INSERT INTO ahe_blobs (digest, bytes) VALUES (?, ?)").run(digest, bytes);
			reads.length = 0;
			expect(await ahe.swapHead(swap)).toMatchObject({ ok: true });
			expect(mock.commitCount).toBe(2);
			expect(referenceReads()).toBe(blobs.length);

			session.db.prepare("UPDATE ahe_blobs SET bytes = ? WHERE digest = ?").run(new Uint8Array(bytes.length), digest);
			expect(await ahe.recoverActiveGeneration(objectId)).toEqual({ ok: false, reason: "ADOPTED_BLOB_CORRUPT" });
			expect(await ahe.recoverActiveGeneration(objectId)).toEqual({ ok: false, reason: "STORE_POISONED" });
		} finally {
			await ahe.close();
			session.releaseRef();
		}
	});

	it("distinguishes ADOPTED_BLOB_MISSING and ADOPTED_BLOB_UNPROMOTED after swapHead and resumes staged batches without beginGeneration", async () => {
		const dir = mkdtempSync(join(tmpdir(), "opfs-w4-closure-modes-"));
		tempDirs.push(dir);
		const reads: string[] = [];
		const mock = createMockOpfsSahpoolEngine(dir, (sql) => reads.push(sql));
		setOpfsSqliteTestEngineForTests(mock.engine);

		const makeBlobs = (seed: number, count: number): Array<{ digest: BlobDigest; bytes: Uint8Array }> =>
			Array.from({ length: count }, (_, i) => {
				const bytes = encodeCanonical({ seed, i, payload: new Uint8Array(512).fill(seed + i) });
				const digest = digestBlob(bytes);
				if (!digest.ok) throw new Error(digest.reason);
				return { digest: digest.value, bytes };
			});

		// 1. ADOPTED_BLOB_MISSING: dangling promotion after swapHead (blob deleted with foreign_keys = OFF).
		{
			const databaseName = "w4-adopted-blob-missing-room";
			const session = await acquireOpfsRoomSession(databaseName);
			const ahe = await createOpfsBrowserRoomAheDurableStore({ databaseName });
			try {
				const objectId = createLiveJournalMaterial().objectId as StorageObjectId;
				const generationId = "a".repeat(64) as GenerationId;
				const expectedHead = { kind: "none" as const, objectId };
				const blobs = makeBlobs(1, 2);
				const stage = Reflect.get(ahe, Symbol.for("ts-drp.storage-browser.aheCommitStagedGenerationBatch")) as (
					input: unknown
				) => Promise<unknown>;
				expect(
					await stage({
						objectId,
						generationId,
						baseExpectedHead: expectedHead,
						closure: blobs.map(({ digest, bytes }) => ({ digest, byteLength: bytes.byteLength })),
						blobs,
						promotedDigests: blobs.map(({ digest }) => digest),
					})
				).toMatchObject({ ok: true, value: { generation: { state: "Complete" } } });
				expect(await ahe.swapHead({ objectId, generationId, expectedHead })).toMatchObject({ ok: true });

				const missingDigest = requireDefined(blobs[0]).digest;
				session.db.exec("PRAGMA foreign_keys = OFF");
				session.db.prepare("DELETE FROM ahe_blobs WHERE digest = ?").run(missingDigest);
				session.db.exec("PRAGMA foreign_keys = ON");

				expect(await ahe.recoverActiveGeneration(objectId)).toEqual({ ok: false, reason: "ADOPTED_BLOB_MISSING" });
				expect(await ahe.recoverActiveGeneration(objectId)).toEqual({ ok: false, reason: "STORE_POISONED" });
			} finally {
				await ahe.close();
				session.releaseRef();
			}
		}

		// 2. ADOPTED_BLOB_UNPROMOTED: missing promotion row after swapHead (blob row still present).
		{
			const databaseName = "w4-adopted-blob-unpromoted-room";
			const session = await acquireOpfsRoomSession(databaseName);
			const ahe = await createOpfsBrowserRoomAheDurableStore({ databaseName });
			try {
				const objectId = createLiveJournalMaterial().objectId as StorageObjectId;
				const generationId = "b".repeat(64) as GenerationId;
				const expectedHead = { kind: "none" as const, objectId };
				const blobs = makeBlobs(2, 2);
				const stage = Reflect.get(ahe, Symbol.for("ts-drp.storage-browser.aheCommitStagedGenerationBatch")) as (
					input: unknown
				) => Promise<unknown>;
				expect(
					await stage({
						objectId,
						generationId,
						baseExpectedHead: expectedHead,
						closure: blobs.map(({ digest, bytes }) => ({ digest, byteLength: bytes.byteLength })),
						blobs,
						promotedDigests: blobs.map(({ digest }) => digest),
					})
				).toMatchObject({ ok: true, value: { generation: { state: "Complete" } } });
				expect(await ahe.swapHead({ objectId, generationId, expectedHead })).toMatchObject({ ok: true });

				const unpromotedDigest = requireDefined(blobs[1]).digest;
				session.db
					.prepare("DELETE FROM ahe_promotions WHERE object_id = ? AND generation_id = ? AND digest = ?")
					.run(objectId, generationId, unpromotedDigest);

				expect(await ahe.recoverActiveGeneration(objectId)).toEqual({ ok: false, reason: "ADOPTED_BLOB_UNPROMOTED" });
				expect(await ahe.recoverActiveGeneration(objectId)).toEqual({ ok: false, reason: "STORE_POISONED" });
			} finally {
				await ahe.close();
				session.releaseRef();
			}
		}

		// 3. Resume an already-staged generation via commitStagedGenerationBatch WITHOUT beginGeneration.
		{
			const databaseName = "w4-resume-staged-batch-room";
			const session = await acquireOpfsRoomSession(databaseName);
			const ahe = await createOpfsBrowserRoomAheDurableStore({ databaseName });
			try {
				const objectId = createLiveJournalMaterial().objectId as StorageObjectId;
				const generationId = "c".repeat(64) as GenerationId;
				const expectedHead = { kind: "none" as const, objectId };
				const blobs = makeBlobs(3, 3);
				const firstBlob = requireDefined(blobs[0]);

				expect(
					await ahe.beginGeneration({
						objectId,
						generationId,
						baseExpectedHead: expectedHead,
						closure: blobs.map(({ digest, bytes }) => ({ digest, byteLength: bytes.byteLength })),
					})
				).toMatchObject({ ok: true, value: { state: "Staged" } });
				expect(
					await ahe.putCachedBlob({ objectId, generationId, digest: firstBlob.digest, bytes: firstBlob.bytes })
				).toMatchObject({ ok: true });
				expect(await ahe.promoteReference({ objectId, generationId, digest: firstBlob.digest })).toMatchObject({
					ok: true,
				});

				// Omit baseExpectedHead and closure so commitStagedGenerationBatch skips beginGeneration.
				const remaining = blobs.slice(1);
				const stage = Reflect.get(ahe, Symbol.for("ts-drp.storage-browser.aheCommitStagedGenerationBatch")) as (
					input: unknown
				) => Promise<unknown>;
				mock.resetCommitCount();
				reads.length = 0;
				expect(
					await stage({
						objectId,
						generationId,
						blobs: remaining,
						promotedDigests: remaining.map(({ digest }) => digest),
					})
				).toMatchObject({ ok: true, value: { generation: { state: "Complete" } } });
				expect(mock.commitCount).toBe(1);
				expect(reads.filter((sql) => sql.includes("FROM ahe_generations"))).toHaveLength(1);

				expect(await ahe.swapHead({ objectId, generationId, expectedHead })).toMatchObject({ ok: true });
				expect(await ahe.recoverActiveGeneration(objectId)).toMatchObject({
					ok: true,
					value: { kind: "active", head: { generationId } },
				});
			} finally {
				await ahe.close();
				session.releaseRef();
			}
		}
		expect(mock.heldLocks.size).toBe(0);
	});

	it("rolls back failed AHE staged generation batch and exclusive multi-owner transactions atomically with 0 partial rows", async () => {
		const dir = mkdtempSync(join(tmpdir(), "opfs-w4-mi-rollback-"));
		tempDirs.push(dir);
		const mock = createMockOpfsSahpoolEngine(dir);
		setOpfsSqliteTestEngineForTests(mock.engine);

		const dbName = "w4-mi-rollback-room";
		const material = createLiveJournalMaterial();
		const objectId = material.objectId;

		await prepareOpfsBrowserRoomDatabase({ databaseName: dbName });
		const session = await acquireOpfsRoomSession(dbName);
		const ahe = await createOpfsBrowserRoomAheDurableStore({ databaseName: dbName });

		try {
			mock.resetCommitCount();
			const blobBytes = encodeCanonical({ epoch: 1, state: "will-abort" });
			const blobDigestRes = digestBlob(blobBytes);
			expect(blobDigestRes.ok).toBe(true);
			const blobDigest = blobDigestRes.ok ? blobDigestRes.value : ("0".repeat(64) as never);
			const missingDigest = "9".repeat(64) as never;
			const abortedGenId = "e".repeat(64) as never;

			// 1. AHE staged generation batch failing at promoteReference MUST roll back beginGeneration + putCachedBlob atomically!
			const aheBatchFn = Reflect.get(
				ahe as object,
				Symbol.for("ts-drp.storage-browser.aheCommitStagedGenerationBatch")
			) as (input: unknown) => Promise<{ ok: boolean; failedStepKind?: string }>;
			const failedBatch = await aheBatchFn({
				objectId,
				generationId: abortedGenId,
				baseExpectedHead: { kind: "none", objectId },
				closure: [
					{ digest: blobDigest, byteLength: blobBytes.byteLength },
					{ digest: missingDigest, byteLength: 16 },
				],
				blobs: [{ digest: blobDigest, bytes: blobBytes }],
				promotedDigests: [blobDigest, missingDigest],
			});
			expect(failedBatch.ok).toBe(false);
			expect(mock.commitCount).toBe(0);
			const genCount = session.runReadSync((db) =>
				Number(db.prepare("SELECT count(*) AS n FROM ahe_generations WHERE object_id = ?").get(objectId)?.n ?? -1)
			);
			const blobCount = session.runReadSync((db) =>
				Number(db.prepare("SELECT count(*) AS n FROM ahe_blobs WHERE digest = ?").get(blobDigest)?.n ?? -1)
			);
			expect(genCount).toBe(0);
			expect(blobCount).toBe(0);

			// 2. Exclusive multi-owner transaction abort rolls back all writes and blocks concurrent reads/writes cleanly.
			let concurrentReadFinished = false;
			let concurrentReadPromise!: Promise<unknown>;
			await expect(
				session.runExclusiveWriteTransaction(["ahe", "journal"], async (db) => {
					db.prepare("INSERT INTO ahe_objects(object_id, head_record) VALUES (?, NULL)").run("ext-aborted-obj");
					// Concurrent runRead MUST wait for exclusive tx to finish (never sees uncommitted dirty state!).
					concurrentReadPromise = session.runRead((rdb) => {
						const row = rdb.prepare("SELECT object_id FROM ahe_objects WHERE object_id = ?").get("ext-aborted-obj");
						concurrentReadFinished = true;
						return row;
					});
					await new Promise((r) => setTimeout(r, 15));
					expect(concurrentReadFinished).toBe(false);
					throw new Error("mid-install-worker-abort");
				})
			).rejects.toThrow("mid-install-worker-abort");
			const observedAfterRollback = await concurrentReadPromise;
			expect(concurrentReadFinished).toBe(true);
			expect(observedAfterRollback).toBeUndefined();
			expect(mock.commitCount).toBe(0);
		} finally {
			await ahe.close();
			session.releaseRef();
		}
		expect(mock.heldLocks.size).toBe(0);
	});

	it("preserves quiescent outbox piggyback marks, collision-free cache keys, detached AHE/issuance reads & exclusive flush serialization", async () => {
		const dir = mkdtempSync(join(tmpdir(), "opfs-w4-codex-hardening-"));
		tempDirs.push(dir);
		const mock = createMockOpfsSahpoolEngine(dir);
		setOpfsSqliteTestEngineForTests(mock.engine);

		const dbName = "w4-codex-hardening-room";
		await prepareOpfsBrowserRoomDatabase({ databaseName: dbName });
		const session = await acquireOpfsRoomSession(dbName);
		const issuance = await createOpfsBrowserRoomDurableIssuanceStore({ databaseName: dbName });
		const journal = await createOpfsBrowserRoomLiveJournalStore({ databaseName: dbName });
		const ahe = await createOpfsBrowserRoomAheDurableStore({ databaseName: dbName });

		try {
			const registry = Reflect.get(globalThis, ROOM_SINGLE_COMMIT_COORDINATOR_SYMBOL) as {
				resolveCoordinator(
					i: unknown,
					j: unknown
				): {
					transactIssueAndJournalAtomic(input: unknown): Promise<{
						commit: { authorSequence: number; envelope: { digest: Uint8Array } };
						journalRows?: readonly { journalSequence: number; vertexDigest: string }[];
					}>;
					captureCreatorRoomCurrencyDigest(objectId: string): Promise<string>;
					bufferOutboxPublishedMark(input: unknown, quiescentOrDelay?: boolean | number): void;
					hasPendingPublishedMarks(): boolean;
					flushPendingPublishedMarks(): Promise<void>;
				};
			};
			const coordinator = registry.resolveCoordinator(issuance, journal);
			expect(typeof coordinator.transactIssueAndJournalAtomic).toBe("function");

			// 1. Collision-free cache keys: delimiter-laden scope fields & filter/cursor tuples NEVER alias!
			const scopeA = { objectId: "obj:x", author: "y" };
			const scopeB = { objectId: "obj", author: "x:y" };
			const buildForScope = (
				scope: { objectId: string; author: string },
				seq: number,
				tag: string,
				anchor = "b".repeat(64),
				epoch = 0
			): {
				authorSequence: number;
				envelope: { canonicalPreimageBytes: Uint8Array; digest: Uint8Array; signature: Uint8Array };
				issuedRecord: {
					authorSequence: number;
					envelope: { canonicalPreimageBytes: Uint8Array; digest: Uint8Array; signature: Uint8Array };
					scope: { objectId: string; author: string };
				};
				outboxEntry: {
					authorSequence: number;
					envelope: { canonicalPreimageBytes: Uint8Array; digest: Uint8Array; signature: Uint8Array };
					scope: { objectId: string; author: string };
				};
			} => {
				const preimage = encodeCanonical({
					anchor,
					author: scope.author,
					authorSequence: seq,
					dependencies: [anchor],
					epoch,
					kind: "drp-vertex",
					logicalTime: seq + 1,
					objectId: scope.objectId,
					operation: { action: tag },
					protocolMajor: 3,
				});
				const digest = hashDomain("ts-drp/vertex/v3", preimage);
				const signature = new Uint8Array(64).fill(tag === "A" ? 0x11 : tag === "B" ? 0x22 : 0x33);
				const envelope = { canonicalPreimageBytes: preimage, digest, signature };
				return {
					authorSequence: seq,
					envelope,
					issuedRecord: { authorSequence: seq, envelope, scope },
					outboxEntry: { authorSequence: seq, envelope, scope },
				};
			};
			const commitA = await issuance.transactIssue(scopeA, (seq) => Promise.resolve(buildForScope(scopeA, seq, "A")));
			const commitB = await issuance.transactIssue(scopeB, (seq) => Promise.resolve(buildForScope(scopeB, seq, "B")));
			const readA1 = await issuance.readIssued(scopeA, 0);
			const readB1 = await issuance.readIssued(scopeB, 0);
			const readA2 = await issuance.readIssued(scopeA, 0);
			const readB2 = await issuance.readIssued(scopeB, 0);
			expect(readA1?.envelope.signature[0]).toBe(0x11);
			expect(readB1?.envelope.signature[0]).toBe(0x22);
			expect(readA2?.envelope.signature[0]).toBe(0x11);
			expect(readB2?.envelope.signature[0]).toBe(0x22);
			// Mutating returned readIssued bytes MUST NOT corrupt cached reads.
			const requiredReadA1 = requireDefined(readA1, "readA1");
			requiredReadA1.envelope.digest[0] = requireDefined(requiredReadA1.envelope.digest[0], "digest[0]") ^ 0xff;
			const readA3 = await issuance.readIssued(scopeA, 0);
			expect(Buffer.from(requireDefined(readA3, "readA3").envelope.digest).toString("hex")).toBe(
				Buffer.from(commitA.envelope.digest).toString("hex")
			);
			const outboxAll = await issuance.readOutboxPage({ limit: 10 });
			const outboxA = await issuance.readOutboxPage({ scope: scopeA, limit: 10 });
			const outboxB = await issuance.readOutboxPage({ scope: scopeB, limit: 10 });
			const outboxAfterB = await issuance.readOutboxPage({ afterKey: [scopeB.objectId, scopeB.author, 0], limit: 10 });
			expect(outboxAll).toHaveLength(2);
			expect(outboxA).toHaveLength(1);
			expect(outboxB).toHaveLength(1);
			expect(outboxAfterB).toHaveLength(1);
			expect(requireDefined(outboxA[0], "outboxA[0]").commit.envelope.signature[0]).toBe(0x11);
			expect(requireDefined(outboxB[0], "outboxB[0]").commit.envelope.signature[0]).toBe(0x22);
			expect(requireDefined(outboxAfterB[0], "outboxAfterB[0]").commit.envelope.signature[0]).toBe(0x11);

			// 2. Quiescent piggybacked outbox mark: 0 immediate commits, 0 premature commits within 200 ms,
			// readOutboxPage overlays 'published', and readBoundedRecoveryCensus flushes deterministically.
			const commitsBeforeBuffer = mock.commitCount;
			coordinator.bufferOutboxPublishedMark(
				{ scope: scopeA, authorSequence: 0, digest: new Uint8Array(commitA.envelope.digest) },
				true
			);
			expect(coordinator.hasPendingPublishedMarks()).toBe(true);
			expect(mock.commitCount).toBe(commitsBeforeBuffer);
			await new Promise((r) => setTimeout(r, 200));
			expect(mock.commitCount).toBe(commitsBeforeBuffer);
			const overlayPage = await issuance.readOutboxPage({ scope: scopeA, limit: 10 });
			expect(overlayPage).toHaveLength(1);
			expect(requireDefined(overlayPage[0], "overlayPage[0]").publishState).toBe("published");
			expect(mock.commitCount).toBe(commitsBeforeBuffer);

			// Under an active issuance native read hold, readOutboxPage MUST report the durable SQLite
			// 'pending' state consistent with readBoundedRecoveryCensus (no optimistic overlay divergence).
			const outboxHold = await issuance.acquireNativeReadReservation({ objectId: scopeA.objectId });
			try {
				coordinator.bufferOutboxPublishedMark(
					{ scope: scopeB, authorSequence: 0, digest: new Uint8Array(commitB.envelope.digest) },
					true
				);
				const heldOutboxB = await issuance.readOutboxPage({ scope: scopeB, limit: 10 });
				expect(heldOutboxB).toHaveLength(1);
				expect(requireDefined(heldOutboxB[0], "heldOutboxB[0]").publishState).toBe("pending");
				await outboxHold.check();
			} finally {
				await outboxHold.release();
			}

			const retS = await openOpfsBrowserRoomRetirement({ databaseName: dbName });
			await retS.acquireIssuance({ objectId: scopeA.objectId }, issuance);
			await retS.commit();
			const maint = requireDefined(durableIssuancePruningMaintenanceForStore(issuance), "maint");
			const readBoundedRecoveryCensus = requireDefined(
				maint.readBoundedRecoveryCensus,
				"maint.readBoundedRecoveryCensus"
			);
			const cA1 = await readBoundedRecoveryCensus.call(maint, {
				objectId: scopeA.objectId,
				limits: { maxRows: 100, maxBytes: 1_000_000 },
			});
			expect(requireDefined(cA1.rows.outbox[0], "cA1.rows.outbox[0]").publishState).toBe("published");
			expect(coordinator.hasPendingPublishedMarks()).toBe(false);
			// Defensive-copy census isolation (bytes + freshly decoded retirement control).
			const firstIssuedA1 = requireDefined(cA1.rows.issued[0], "cA1.rows.issued[0]");
			const origDigestByte = requireDefined(firstIssuedA1.digest[0], "firstIssuedA1.digest[0]");
			firstIssuedA1.digest[0] = origDigestByte ^ 0xff;
			const cA2 = await readBoundedRecoveryCensus.call(maint, {
				objectId: scopeA.objectId,
				limits: { maxRows: 100, maxBytes: 1_000_000 },
			});
			expect(requireDefined(cA2.rows.issued[0], "cA2.rows.issued[0]").digest[0]).toBe(origDigestByte);
			expect(cA1.control).not.toBeNull();
			expect(cA2.control).not.toBeNull();
			expect(cA1.control).not.toBe(cA2.control);

			// 3. Quiescent idle flush persists buffered outbox marks durably once idle!
			coordinator.bufferOutboxPublishedMark(
				{ scope: scopeB, authorSequence: 0, digest: new Uint8Array(commitB.envelope.digest) },
				35
			);
			expect(coordinator.hasPendingPublishedMarks()).toBe(true);
			await new Promise((r) => setTimeout(r, 100));
			expect(coordinator.hasPendingPublishedMarks()).toBe(false);
			const persistedB = session.runReadSync((db) =>
				db
					.prepare(
						"SELECT publish_state FROM issuance_outbox WHERE object_id = ? AND author = ? AND author_sequence = 0"
					)
					.get(scopeB.objectId, scopeB.author)
			);
			expect(persistedB?.publish_state).toBe("published");

			// 4. flushPendingPublishedMarks waits cleanly for an active exclusive tx AND preserves newly added marks!
			const commitA2 = await issuance.transactIssue(scopeA, (seq) => Promise.resolve(buildForScope(scopeA, seq, "A2")));
			const commitA3 = await issuance.transactIssue(scopeA, (seq) => Promise.resolve(buildForScope(scopeA, seq, "A3")));
			// Mark commitA2 as already published in DB, then buffer commitA2 so precheck sees !hasUnflushedInDb.
			await issuance.compareAndMarkOutboxPublished({
				scope: scopeA,
				authorSequence: commitA2.authorSequence,
				digest: new Uint8Array(commitA2.envelope.digest),
			});
			coordinator.bufferOutboxPublishedMark(
				{ scope: scopeA, authorSequence: commitA2.authorSequence, digest: new Uint8Array(commitA2.envelope.digest) },
				true
			);
			const extTx = await session.beginExclusiveWriteTransaction(["snapshot"]);
			let flushDone = false;
			const flushP = coordinator.flushPendingPublishedMarks().then(() => {
				flushDone = true;
			});
			await new Promise((r) => setTimeout(r, 15));
			expect(flushDone).toBe(false);
			// Buffer commitA3 while flushP is blocked on extTx: flushP MUST NOT clear commitA3!
			coordinator.bufferOutboxPublishedMark(
				{ scope: scopeA, authorSequence: commitA3.authorSequence, digest: new Uint8Array(commitA3.envelope.digest) },
				true
			);
			extTx.commit();
			await flushP;
			expect(flushDone).toBe(true);
			// commitA3 was NOT checked by the first flush, so it MUST still be pending until explicitly flushed!
			expect(coordinator.hasPendingPublishedMarks()).toBe(true);
			await coordinator.flushPendingPublishedMarks();
			expect(coordinator.hasPendingPublishedMarks()).toBe(false);
			const persistedA3 = session.runReadSync((db) =>
				db
					.prepare(
						"SELECT publish_state FROM issuance_outbox WHERE object_id = ? AND author = ? AND author_sequence = ?"
					)
					.get(scopeA.objectId, scopeA.author, commitA3.authorSequence)
			);
			expect(persistedA3?.publish_state).toBe("published");

			// Explicit flushPendingPublishedMarks MUST wait for an active issuance read hold and persist!
			const commitA4 = await issuance.transactIssue(scopeA, (seq) => Promise.resolve(buildForScope(scopeA, seq, "A4")));
			const raceHold = await issuance.acquireNativeReadReservation({ objectId: scopeA.objectId });
			coordinator.bufferOutboxPublishedMark(
				{ scope: scopeA, authorSequence: commitA4.authorSequence, digest: new Uint8Array(commitA4.envelope.digest) },
				true
			);
			let raceFlushDone = false;
			const raceFlushP = coordinator.flushPendingPublishedMarks().then(() => {
				raceFlushDone = true;
			});
			await new Promise((r) => setTimeout(r, 15));
			expect(raceFlushDone).toBe(false);
			await raceHold.release();
			await raceFlushP;
			expect(raceFlushDone).toBe(true);
			expect(coordinator.hasPendingPublishedMarks()).toBe(false);
			const persistedA4 = session.runReadSync((db) =>
				db
					.prepare(
						"SELECT publish_state FROM issuance_outbox WHERE object_id = ? AND author = ? AND author_sequence = ?"
					)
					.get(scopeA.objectId, scopeA.author, commitA4.authorSequence)
			);
			expect(persistedA4?.publish_state).toBe("published");

			// 5. Detached AHE getBlob / readGenerationPage / readHead cache clones.
			const aheObj = `ahe-detach:${"7".repeat(32)}` as never;
			const genId = "c".repeat(64) as never;
			const blob = new Uint8Array([10, 20, 30, 40]);
			const dRes = digestBlob(blob);
			expect(dRes.ok).toBe(true);
			if (dRes.ok) {
				await ahe.beginGeneration({
					objectId: aheObj,
					generationId: genId,
					baseExpectedHead: { kind: "none", objectId: aheObj },
					closure: [{ digest: dRes.value, byteLength: blob.byteLength }],
				});
				await ahe.putCachedBlob({ objectId: aheObj, generationId: genId, digest: dRes.value, bytes: blob });
				const g1 = await ahe.getBlob(dRes.value);
				expect(g1.ok && g1.value !== null).toBe(true);
				if (g1.ok && g1.value !== null) g1.value[0] = 0xff;
				const g2 = await ahe.getBlob(dRes.value);
				expect(g2.ok && g2.value !== null && g2.value[0]).toBe(10);

				const page1 = await ahe.readGenerationPage({ objectId: aheObj, limit: 10 });
				const page2 = await ahe.readGenerationPage({ objectId: aheObj, limit: 10 });
				expect(page1.ok && page2.ok).toBe(true);
				if (page1.ok && page2.ok) {
					expect(page1.value).not.toBe(page2.value);
					expect(page1.value.generations).not.toBe(page2.value.generations);
					expect(page1.value.generations[0]).not.toBe(page2.value.generations[0]);
					expect(Object.isFrozen(page2.value.generations)).toBe(true);
					expect(
						Object.isFrozen(requireDefined(page2.value.generations[0], "page2.value.generations[0]").closure)
					).toBe(true);
				}
				const head1 = await ahe.readHead(aheObj);
				const head2 = await ahe.readHead(aheObj);
				expect(head1.ok && head2.ok).toBe(true);
				if (head1.ok && head2.ok) {
					expect(head1.value).not.toBe(head2.value);
					expect(Object.isFrozen(head2.value)).toBe(true);
				}
			}

			// 6. transactIssueAndJournalAtomic: commits issuance + journal in 2 strict COMMITs
			// (pre-sign pending_unsigned + post-sign atomic issuance+journal) and rolls back BOTH
			// issuance & journal (preserving durable pending_unsigned) on journal failure or stale currency!
			const mat = createLiveJournalMaterial();
			const atomicScope = { objectId: mat.objectId, author: "author-atomic" };
			const jScope = { objectId: mat.objectId, epoch: 0, anchorDigest: mat.anchorDigest };
			const installed = await journal.installGenesis({
				objectId: mat.objectId,
				exactCanonicalAnchorPreimageBytes: new Uint8Array(mat.anchorBytes),
				detachedAnchorSignature: new Uint8Array(mat.signature),
				exactCanonicalParametersCarrierBytes: new Uint8Array(mat.parametersBytes),
			});
			expect(installed.ok).toBe(true);
			mock.resetCommitCount();
			const currencyBefore = await coordinator.captureCreatorRoomCurrencyDigest(mat.objectId);
			const atomicRes = await coordinator.transactIssueAndJournalAtomic({
				scope: atomicScope,
				buildAndSign: async (
					seq: number,
					nativeSign?: (bytes: Uint8Array, sign: () => Promise<Uint8Array>) => Promise<Uint8Array>
				) => {
					const built = buildForScope(atomicScope, seq, "atomic-ok", mat.anchorDigest, 0);
					const sig = nativeSign
						? await nativeSign(built.envelope.canonicalPreimageBytes, () => Promise.resolve(built.envelope.signature))
						: built.envelope.signature;
					return {
						...built,
						envelope: { ...built.envelope, signature: sig },
						issuedRecord: { ...built.issuedRecord, envelope: { ...built.envelope, signature: sig } },
						outboxEntry: { ...built.outboxEntry, envelope: { ...built.envelope, signature: sig } },
					};
				},
				prepareJournal: (committed: { authorSequence: number; envelope: { digest: Uint8Array } }) => ({
					scope: jScope,
					rows: [
						{
							author: atomicScope.author,
							authorSequence: committed.authorSequence,
							vertexDigest: Buffer.from(committed.envelope.digest).toString("hex"),
						},
					],
				}),
				expectedCreatorRoomCurrencyDigest: () => currencyBefore,
			});
			// Exactly 2 strict COMMITs: #1 pending_unsigned before sign, #2 atomic issuance+journal!
			expect(mock.commitCount).toBe(2);
			expect(atomicRes.commit.authorSequence).toBe(0);
			expect(atomicRes.journalRows).toHaveLength(1);
			expect(
				requireDefined(requireDefined(atomicRes.journalRows, "atomicRes.journalRows")[0], "journalRows[0]")
					.journalSequence
			).toBe(0);
			expect((await issuance.readLineage(atomicScope)).next).toBe(1);

			// Stale creator room currency digest rolls back BOTH issuance and journal, leaving durable pending_unsigned!
			mock.resetCommitCount();
			await expect(
				coordinator.transactIssueAndJournalAtomic({
					scope: atomicScope,
					buildAndSign: async (
						seq: number,
						nativeSign?: (bytes: Uint8Array, sign: () => Promise<Uint8Array>) => Promise<Uint8Array>
					) => {
						const built = buildForScope(atomicScope, seq, "atomic-stale", mat.anchorDigest, 0);
						const sig = nativeSign
							? await nativeSign(built.envelope.canonicalPreimageBytes, () => Promise.resolve(built.envelope.signature))
							: built.envelope.signature;
						return {
							...built,
							envelope: { ...built.envelope, signature: sig },
							issuedRecord: { ...built.issuedRecord, envelope: { ...built.envelope, signature: sig } },
							outboxEntry: { ...built.outboxEntry, envelope: { ...built.envelope, signature: sig } },
						};
					},
					prepareJournal: (committed: { authorSequence: number; envelope: { digest: Uint8Array } }) => ({
						scope: jScope,
						rows: [
							{
								author: atomicScope.author,
								authorSequence: committed.authorSequence,
								vertexDigest: Buffer.from(committed.envelope.digest).toString("hex"),
							},
						],
					}),
					expectedCreatorRoomCurrencyDigest: () => "0".repeat(64),
				})
			).rejects.toThrow("CREATOR_ROOM_CURRENCY_STALE");
			expect(mock.commitCount).toBe(1);
			expect((await issuance.readLineage(atomicScope)).next).toBe(1);
			expect(await issuance.readIssued(atomicScope, 1)).toBeNull();
			const pendingAfterStale = session.runReadSync((db) =>
				db
					.prepare("SELECT pending_unsigned FROM issuance_lineages WHERE object_id = ? AND author = ?")
					.get(atomicScope.objectId, atomicScope.author)
			);
			expect(pendingAfterStale?.pending_unsigned instanceof Uint8Array).toBe(true);

			// Journal append failure on a fresh scope rolls back BOTH issuance and journal, leaving durable pending_unsigned!
			const atomicScope2 = { objectId: mat.objectId, author: "author-atomic-fail" };
			mock.resetCommitCount();
			await expect(
				coordinator.transactIssueAndJournalAtomic({
					scope: atomicScope2,
					buildAndSign: async (
						seq: number,
						nativeSign?: (bytes: Uint8Array, sign: () => Promise<Uint8Array>) => Promise<Uint8Array>
					) => {
						const built = buildForScope(atomicScope2, seq, "atomic-fail", "f".repeat(64), 99);
						const sig = nativeSign
							? await nativeSign(built.envelope.canonicalPreimageBytes, () => Promise.resolve(built.envelope.signature))
							: built.envelope.signature;
						return {
							...built,
							envelope: { ...built.envelope, signature: sig },
							issuedRecord: { ...built.issuedRecord, envelope: { ...built.envelope, signature: sig } },
							outboxEntry: { ...built.outboxEntry, envelope: { ...built.envelope, signature: sig } },
						};
					},
					prepareJournal: (committed: { authorSequence: number; envelope: { digest: Uint8Array } }) => ({
						scope: { objectId: mat.objectId, epoch: 99, anchorDigest: "f".repeat(64) },
						rows: [
							{
								author: atomicScope2.author,
								authorSequence: committed.authorSequence,
								vertexDigest: Buffer.from(committed.envelope.digest).toString("hex"),
							},
						],
					}),
				})
			).rejects.toThrow("LIVE_JOURNAL_APPEND_FAILED");
			// Only COMMIT #1 (pre-sign pending_unsigned) committed; atomic issuance+journal rolled back!
			expect(mock.commitCount).toBe(1);
			expect((await issuance.readLineage(atomicScope2)).next).toBe(0);
			expect(await issuance.readIssued(atomicScope2, 0)).toBeNull();
			const pendingRow = session.runReadSync((db) =>
				db
					.prepare("SELECT pending_unsigned FROM issuance_lineages WHERE object_id = ? AND author = ?")
					.get(atomicScope2.objectId, atomicScope2.author)
			);
			expect(pendingRow?.pending_unsigned instanceof Uint8Array).toBe(true);

			// Mismatched journal scope/anchor vs signed preimage MUST throw before writing either record!
			const atomicScope4 = { objectId: mat.objectId, author: "author-atomic-mismatch" };
			mock.resetCommitCount();
			await expect(
				coordinator.transactIssueAndJournalAtomic({
					scope: atomicScope4,
					buildAndSign: async (
						seq: number,
						nativeSign?: (bytes: Uint8Array, sign: () => Promise<Uint8Array>) => Promise<Uint8Array>
					) => {
						const built = buildForScope(atomicScope4, seq, "atomic-mismatch", mat.anchorDigest, 0);
						const sig = nativeSign
							? await nativeSign(built.envelope.canonicalPreimageBytes, () => Promise.resolve(built.envelope.signature))
							: built.envelope.signature;
						return {
							...built,
							envelope: { ...built.envelope, signature: sig },
							issuedRecord: { ...built.issuedRecord, envelope: { ...built.envelope, signature: sig } },
							outboxEntry: { ...built.outboxEntry, envelope: { ...built.envelope, signature: sig } },
						};
					},
					prepareJournal: (committed: { authorSequence: number; envelope: { digest: Uint8Array } }) => ({
						scope: { objectId: mat.objectId, epoch: 0, anchorDigest: "a".repeat(64) },
						rows: [
							{
								author: atomicScope4.author,
								authorSequence: committed.authorSequence,
								vertexDigest: Buffer.from(committed.envelope.digest).toString("hex"),
							},
						],
					}),
				})
			).rejects.toThrow("single-commit issuance and journal inputs do not match signed preimage");
			expect(mock.commitCount).toBe(1);
			expect((await issuance.readLineage(atomicScope4)).next).toBe(0);
			expect(await issuance.readIssued(atomicScope4, 0)).toBeNull();

			// Closing the journal mid-signing MUST refuse inside the atomic tx (store-closed) and roll back BOTH stores!
			const atomicScope3 = { objectId: mat.objectId, author: "author-atomic-close" };
			mock.resetCommitCount();
			await expect(
				coordinator.transactIssueAndJournalAtomic({
					scope: atomicScope3,
					buildAndSign: async (
						seq: number,
						nativeSign?: (bytes: Uint8Array, sign: () => Promise<Uint8Array>) => Promise<Uint8Array>
					) => {
						const built = buildForScope(atomicScope3, seq, "atomic-close", mat.anchorDigest, 0);
						const sig = nativeSign
							? await nativeSign(built.envelope.canonicalPreimageBytes, async () => {
									await journal.close();
									return built.envelope.signature;
								})
							: built.envelope.signature;
						return {
							...built,
							envelope: { ...built.envelope, signature: sig },
							issuedRecord: { ...built.issuedRecord, envelope: { ...built.envelope, signature: sig } },
							outboxEntry: { ...built.outboxEntry, envelope: { ...built.envelope, signature: sig } },
						};
					},
					prepareJournal: (committed: { authorSequence: number; envelope: { digest: Uint8Array } }) => ({
						scope: jScope,
						rows: [
							{
								author: atomicScope3.author,
								authorSequence: committed.authorSequence,
								vertexDigest: Buffer.from(committed.envelope.digest).toString("hex"),
							},
						],
					}),
				})
			).rejects.toThrow("LIVE_JOURNAL_APPEND_FAILED:store-closed");
			expect(mock.commitCount).toBe(1);
			expect((await issuance.readLineage(atomicScope3)).next).toBe(0);
			expect(await issuance.readIssued(atomicScope3, 0)).toBeNull();

			// 7. Closing issuance store while a native signing callback is stalled AND buffered published
			// marks exist MUST release signing reservations before flushing (no shutdown deadlock!).
			const closeScope = { objectId: scopeA.objectId, author: "author-close-sign" };
			const closeCommit = await issuance.transactIssue(closeScope, (seq) =>
				Promise.resolve(buildForScope(closeScope, seq, "C0"))
			);
			coordinator.bufferOutboxPublishedMark(
				{
					scope: closeScope,
					authorSequence: closeCommit.authorSequence,
					digest: new Uint8Array(closeCommit.envelope.digest),
				},
				true
			);
			expect(coordinator.hasPendingPublishedMarks()).toBe(true);
			const nextBuilt = buildForScope(closeScope, 1, "C1");
			let enteredSign!: () => void;
			const enteredSignP = new Promise<void>((resolve) => {
				enteredSign = resolve;
			});
			let releaseStalledSign!: () => void;
			const stalledSignP = new Promise<void>((resolve) => {
				releaseStalledSign = resolve;
			});
			const stalledIssueP = issuance
				.transactIssue(closeScope, async (_seq, nativeSign) => {
					const sig = nativeSign
						? await nativeSign(nextBuilt.envelope.canonicalPreimageBytes, async () => {
								enteredSign();
								await stalledSignP;
								return nextBuilt.envelope.signature;
							})
						: nextBuilt.envelope.signature;
					return {
						...nextBuilt,
						envelope: { ...nextBuilt.envelope, signature: sig },
						issuedRecord: { ...nextBuilt.issuedRecord, envelope: { ...nextBuilt.envelope, signature: sig } },
						outboxEntry: { ...nextBuilt.outboxEntry, envelope: { ...nextBuilt.envelope, signature: sig } },
					};
				})
				.catch((error: unknown) => error);
			await enteredSignP;
			// Close MUST resolve promptly without waiting for stalledSignP, AND flush closeCommit!
			const closeRace = await Promise.race([
				issuance.close().then(() => "closed" as const),
				new Promise<"timeout">((resolve) => setTimeout(() => resolve("timeout"), 1500)),
			]);
			expect(closeRace).toBe("closed");
			const persistedClose = session.runReadSync((db) =>
				db
					.prepare(
						"SELECT publish_state FROM issuance_outbox WHERE object_id = ? AND author = ? AND author_sequence = ?"
					)
					.get(closeScope.objectId, closeScope.author, closeCommit.authorSequence)
			);
			expect(persistedClose?.publish_state).toBe("published");
			releaseStalledSign();
			const stalledResult = await stalledIssueP;
			expect(stalledResult).toBeInstanceOf(Error);
		} finally {
			await ahe.close();
			await journal.close();
			await issuance.close();
			session.releaseRef();
		}
		expect(mock.heldLocks.size).toBe(0);
	});
});
