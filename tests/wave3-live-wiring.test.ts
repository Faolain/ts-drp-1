/* eslint-disable @typescript-eslint/explicit-function-return-type -- Wave-3 integrated cross-boundary composition & Codex regression suite. */
import { compareBytes, decodeCanonical, encodeCanonical, hashDomain } from "@ts-drp/canonical";
import {
	aheRetirementGenerationIdentity,
	type AheRetirementPreparation,
	digestBlob,
	encodeGenerationRecordV1,
	type StorageObjectId,
} from "@ts-drp/storage";
import {
	createOpfsBrowserRoomAheDurableStore,
	createOpfsBrowserRoomDurableIssuanceStore,
	createOpfsBrowserRoomLiveJournalStore,
	createOpfsBrowserRoomSnapshotQuarantineStore,
	openOpfsBrowserRoomRetirement,
	openOpfsBrowserRoomSealVoteStore,
	opfsRoomDirectoryExists,
	opfsRoomIdentity,
	OpfsSqliteError,
	prepareOpfsBrowserRoomDatabase,
	setOpfsSqliteTestEngineForTests,
	type SqliteSyncDb,
	type SqlParamValue,
	type SqlRow,
} from "@ts-drp/storage-browser/maintenance";
import { Message, MessageType } from "@ts-drp/types";
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it } from "vitest";

import { createLiveJournalMaterial } from "./fixtures/phase-3a1b-p4/live-journal-contract.js";
import {
	ScriptedSnapshotChunkPort,
	snapshotPeerAuthorization,
} from "./fixtures/phase-4c-v3/snapshot-pull-transport.js";
import type { SnapshotQuarantineFixture } from "./fixtures/phase-4c-v3/snapshot-quarantine-contract.js";
import { openShippingChatCatalogs } from "../examples/chat/src/chat-catalogs.js";
import {
	createShippingV3ChatApplication,
	type ShippingChatProjection,
} from "../examples/chat/src/v3-chat-application.js";
import { createV3RoomSession } from "../examples/v3-room/src/index.js";
import {
	applyRichTextOperation,
	buildAddMarkOp,
	buildDeleteOp,
	buildInsertOp,
	captureRelativeCursor,
	compactRichTextEpoch,
	createRichTextState,
	createV3RichTextDescriptor,
	decodeRichTextCursorPayload,
	encodeRichTextCursorPayload,
	getRichTextTombstoneCount,
	getRichTextVisibleText,
	resolveRelativeCursor,
	resolveRichTextMarks,
	RICHTEXT_CURSOR_MAX_PAYLOAD_BYTES,
	type RichTextState,
} from "../packages/blueprints/src/richtext/index.js";
import { NodeRoomNetworkAdapter } from "../packages/node/src/room-network.js";
import { createV3SnapshotTransferOwner } from "../packages/node/src/snapshot-transfer.js";
import type { V3RoomAcceptedOperation, V3RoomApplication } from "../packages/node/src/v3-room.js";
import { authorizeBinaryAclV4 } from "../packages/protocol-v3/src/binary-acl-v4.js";
import {
	decodeColumnarSnapshotV2,
	encodeColumnarSnapshotV2,
} from "../packages/protocol-v3/src/columnar-snapshot-v2.js";
import type { LatchedAclGroup, LatchedAclSnapshot } from "../packages/protocol-v3/src/latched-acl.js";
import { decodeSnapshotManifest, encodeSnapshotTransfer } from "../packages/protocol-v3/src/snapshot-transfer.js";
import { acquireOpfsRoomSession } from "../packages/storage-browser/dist/src/opfs-sqlite/room-database.js";

const SNAPSHOT_PROFILE = Object.freeze({
	maxManifestBytes: 212_387 as const,
	maxSnapshotBytes: 268_435_456 as const,
	snapshotChunkBytes: 131_072 as const,
});

const tempDirs: string[] = [];

afterEach(() => {
	setOpfsSqliteTestEngineForTests(undefined);
	while (tempDirs.length > 0) {
		const dir = tempDirs.pop();
		if (dir !== undefined) rmSync(dir, { force: true, recursive: true });
	}
});

function requireDefined<T>(value: T | null | undefined, label = "value"): T {
	if (value === null || value === undefined) {
		throw new Error(`Expected ${label} to be defined`);
	}
	return value;
}

function detHex32(seed: string): string {
	return createHash("sha256").update(seed).digest("hex");
}

function makeLatchedAcl(objectId: string, epoch: number, writerCount: number): LatchedAclSnapshot {
	const authors = Array.from({ length: writerCount }, (_, i) => detHex32(`w3-acl:${objectId}:${i}`)).sort();
	const members = authors.map((author, index) => {
		const groups: LatchedAclGroup[] = index === 0 ? ["admin", "finality", "writer"] : ["writer"];
		return Object.freeze({
			author,
			finalityKey: index === 0 ? author : null,
			groups: Object.freeze(groups),
		});
	});
	return Object.freeze({
		epoch,
		kind: "drp-v3-latched-acl" as const,
		members: Object.freeze(members),
		objectId,
		permissionless: false,
		version: 3 as const,
	});
}

function createMockOpfsSahpoolEngine(rootDir: string) {
	const heldLocks = new Set<string>();
	const existingDirs = new Set<string>();
	let commitCount = 0;

	const wrapDb = (databaseName: string, directory: string, raw: DatabaseSync): SqliteSyncDb => {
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
			databaseName,
			get closed() {
				return closed;
			},
			get journalMode() {
				return String(
					(raw.prepare("PRAGMA journal_mode").get() as { journal_mode?: unknown } | undefined)?.journal_mode ??
						"truncate"
				);
			},
			get synchronous() {
				return Number(
					(raw.prepare("PRAGMA synchronous").get() as { synchronous?: unknown } | undefined)?.synchronous ?? 2
				);
			},
			exec(sql: string) {
				if (closed) throw new OpfsSqliteError("STORE_CLOSED", "SQLite DB closed");
				if (/^\s*COMMIT\b/iu.test(sql)) commitCount += 1;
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
					heldLocks.delete(directory);
				}
			},
		};
	};

	return {
		heldLocks,
		get commitCount() {
			return commitCount;
		},
		resetCommitCount() {
			commitCount = 0;
		},
		existingDirs,
		filePathFor(databaseName: string): string {
			const id = opfsRoomIdentity(databaseName);
			return join(rootDir, `${id.slug}.sqlite`);
		},
		engine: {
			supported: true,
			open(databaseName: string): Promise<SqliteSyncDb> {
				try {
					const id = opfsRoomIdentity(databaseName);
					if (heldLocks.has(id.directory)) {
						throw new OpfsSqliteError("OPFS_LOCK_CONTENTION", `Room ${id.directory} already locked`);
					}
					const filePath = join(rootDir, `${id.slug}.sqlite`);
					const raw = new DatabaseSync(filePath);
					raw.exec("PRAGMA foreign_keys = ON");
					raw.exec("PRAGMA journal_mode = TRUNCATE");
					raw.exec("PRAGMA synchronous = FULL");
					heldLocks.add(id.directory);
					existingDirs.add(id.directory);
					return Promise.resolve(wrapDb(databaseName, id.directory, raw));
				} catch (error) {
					return Promise.reject(error);
				}
			},
			exists(databaseName: string): Promise<boolean> {
				return Promise.resolve(existingDirs.has(opfsRoomIdentity(databaseName).directory));
			},
		},
	};
}

function makeQuarantineFixtureFromTransfer(
	objectId: string,
	epoch: number,
	anchor: string,
	transfer: ReturnType<typeof encodeSnapshotTransfer>
): SnapshotQuarantineFixture {
	const decoded = decodeSnapshotManifest({
		exactCanonicalManifestBytes: transfer.exactCanonicalManifestBytes,
		expectedManifestDigest: transfer.manifestDigest,
		profile: SNAPSHOT_PROFILE,
	});
	const scope = Object.freeze({
		anchor,
		epoch,
		manifestDigest: transfer.manifestDigest,
		objectId,
	});
	const totalBytes = transfer.chunks.reduce((sum, c) => sum + c.byteLength, 0);
	return Object.freeze({
		chunks: transfer.chunks,
		declaration: Object.freeze({
			chunks: decoded.chunks,
			exactCanonicalManifestBytes: transfer.exactCanonicalManifestBytes,
			scope,
			totalBytes,
		}),
		manifestDigest: transfer.manifestDigest,
		payloadDigest: transfer.payloadDigest,
		totalBytes,
	});
}

describe("Wave 3 cross-boundary integration (13a OPFS-SQLite + 13b Columnar v2/ACL v4 + 13c Rich-Text/Chat v6)", () => {
	it("composes 13c compacted v3-richtext.v1 + 13b Columnar Snapshot v2 / Binary ACL v4 + 13a opfs-sqlite-strict quarantine transfer end-to-end", async () => {
		const dir = mkdtempSync(join(tmpdir(), "w3-live-wiring-"));
		tempDirs.push(dir);
		const mockOpfs = createMockOpfsSahpoolEngine(dir);
		setOpfsSqliteTestEngineForTests(mockOpfs.engine);

		const objectId = "room:w3-integrated-richtext";
		const epoch = 4;
		const anchor = detHex32("w3-anchor:richtext");
		const archiveIndexRoot = detHex32("w3-archive-root:richtext");
		const blueprintDigest = detHex32("w3-blueprint:v3-richtext.v1");
		const aclV3 = makeLatchedAcl(objectId, epoch + 1, 64);
		const authorA = requireDefined(aclV3.members[0], "aclV3.members[0]").author;
		const authorB = requireDefined(aclV3.members[1], "aclV3.members[1]").author;

		// 1. Track 13c: Build multi-writer YATA/Peritext document, format, edit, and hard-compact epoch (0 tombstones).
		let rt: RichTextState = createRichTextState("Wave 3 collaborative engine");
		rt = applyRichTextOperation(rt, buildAddMarkOp(rt, authorA, 1, 0, 6, "bold"));
		rt = applyRichTextOperation(rt, buildAddMarkOp(rt, authorA, 2, 7, 20, "italic"));
		rt = applyRichTextOperation(rt, buildAddMarkOp(rt, authorB, 1, 21, 27, "link", { href: "https://drp.tech/v3" }));
		rt = applyRichTextOperation(rt, buildInsertOp(rt, authorB, 2, 27, " — fast"));
		rt = applyRichTextOperation(rt, buildDeleteOp(rt, authorA, 3, 21, 27));
		rt = applyRichTextOperation(rt, buildInsertOp(rt, authorA, 4, 21, "runtime"));
		expect(getRichTextTombstoneCount(rt)).toBeGreaterThan(0);

		const preCompactText = getRichTextVisibleText(rt);
		const preCompactMarks = resolveRichTextMarks(rt);
		const compacted = compactRichTextEpoch(rt);
		expect(getRichTextTombstoneCount(compacted)).toBe(0);
		expect(getRichTextVisibleText(compacted)).toBe(preCompactText);
		expect(resolveRichTextMarks(compacted)).toEqual(preCompactMarks);

		// Verify Track 13c v4 ephemeral cursor framing stays within <= 32 B payload cap across compaction.
		const relCursor = captureRelativeCursor(rt, 7, 20);
		const resolvedAfterCompact = resolveRelativeCursor(compacted, relCursor);
		const cursorBytes = encodeRichTextCursorPayload({
			anchor: resolvedAfterCompact.anchor,
			color: "#3b82f6",
			epoch: compacted.epoch,
			head: resolvedAfterCompact.head,
			name: "alice",
		});
		expect(cursorBytes.byteLength).toBeLessThanOrEqual(RICHTEXT_CURSOR_MAX_PAYLOAD_BYTES);
		const decodedCursor = decodeRichTextCursorPayload(cursorBytes);
		expect(decodedCursor.name).toBe("alice");
		expect(decodedCursor.color).toBe("#3b82f6");
		expect(decodedCursor.epoch).toBe(compacted.epoch);

		// 2. Track 13b: Encode canonical v1 snapshot payload containing 13c Rich-Text state + 64w successor ACL to Columnar v2.
		const v1PayloadObject = Object.freeze({
			acl: aclV3,
			anchor,
			application: compacted,
			archiveIndexRoot,
			blueprintDigest,
			epoch,
			kind: "drp-snapshot-payload" as const,
			objectId,
			protocolMajor: 3 as const,
			schemaVersion: 1 as const,
		});
		const v1PayloadBytes = encodeCanonical(v1PayloadObject);
		const v2Encoded = encodeColumnarSnapshotV2({
			acl: aclV3,
			anchor,
			application: compacted,
			archiveIndexRoot,
			blueprintDigest,
			epoch,
			objectId,
		});
		expect(v2Encoded.compressedBytes.byteLength).toBeLessThan(v1PayloadBytes.byteLength);

		const transferV2 = encodeSnapshotTransfer({
			aclDigest: v2Encoded.canonicalAclV3Digest,
			anchor,
			epoch,
			exactCanonicalPayloadBytes: v2Encoded.compressedBytes,
			objectId,
			profile: SNAPSHOT_PROFILE,
			schemaVersion: 2,
			stateDigest: v2Encoded.applicationStateDigest,
		});
		const fixtureV2 = makeQuarantineFixtureFromTransfer(objectId, epoch, anchor, transferV2);

		// 3. Track 13a + 13b: Persist & receive v2 snapshot via opfs-sqlite-strict quarantine store & V3SnapshotTransferOwner.
		const dbName = "w3-live-wiring-opfs-room";
		await prepareOpfsBrowserRoomDatabase({ databaseName: dbName });
		expect(existsSync(mockOpfs.filePathFor(dbName))).toBe(true);
		const opfsQuarantineStore = await createOpfsBrowserRoomSnapshotQuarantineStore({ databaseName: dbName });
		const scope = await opfsQuarantineStore.openScope(fixtureV2.declaration);
		const transport = new ScriptedSnapshotChunkPort(fixtureV2, new Map([["peer:creator", "honest"]]));
		const transferOwner = createV3SnapshotTransferOwner({ transport });

		try {
			// Default creator-adoption / governed-freeze boundary MUST reject schemaVersion: 2 when acceptedSchemaVersions is omitted!
			await expect(
				transferOwner.receiveBytes({
					authorization: snapshotPeerAuthorization(["peer:creator"]),
					descriptors: fixtureV2.declaration.chunks,
					exactCanonicalManifestBytes: fixtureV2.declaration.exactCanonicalManifestBytes,
					expectedManifestDigest: fixtureV2.manifestDigest,
					peers: ["peer:creator"],
					quarantine: scope,
				})
			).rejects.toMatchObject({ code: "manifest-invalid" });

			// Opt-in schemaVersion: 2 transfer succeeds into opfs-sqlite-strict quarantine!
			const received = await transferOwner.receiveBytes({
				acceptedSchemaVersions: [1, 2],
				authorization: snapshotPeerAuthorization(["peer:creator"]),
				columnarV2: { maxDecompressedBytes: 4 * 1024 * 1024 },
				descriptors: fixtureV2.declaration.chunks,
				exactCanonicalManifestBytes: fixtureV2.declaration.exactCanonicalManifestBytes,
				expectedManifestDigest: fixtureV2.manifestDigest,
				peers: ["peer:creator"],
				quarantine: scope,
			});
			expect(received.stats.exactReceivedBytes).toBe(v2Encoded.compressedBytes.byteLength);

			// Read verified chunks back from opfs-sqlite-strict quarantine and decode back to canonical v1 + Rich-Text state.
			const port = scope.verificationQuarantine.open(new AbortController().signal);
			const reassembled = new Uint8Array(received.reference.exactByteLength);
			try {
				let offset = 0;
				for (const desc of fixtureV2.declaration.chunks) {
					const chunk = await port.read(desc);
					expect(chunk).toBeDefined();
					const chunkBytes = requireDefined(chunk, "snapshot chunk");
					reassembled.set(chunkBytes, offset);
					offset += chunkBytes.byteLength;
				}
			} finally {
				await port.discard();
			}

			const decoded = decodeColumnarSnapshotV2(reassembled, {
				expectedAclDigest: v2Encoded.canonicalAclV3Digest,
				expectedPayloadDigest: transferV2.payloadDigest,
				expectedSchemaVersion: 2,
				expectedStateDigest: v2Encoded.applicationStateDigest,
			});
			expect(decoded.ok).toBe(true);
			if (!decoded.ok) throw new Error(`v2 decode failed: ${decoded.reason}`);
			expect(compareBytes(decoded.snapshot.canonicalV1PayloadBytes, v1PayloadBytes)).toBe(0);
			const binaryAclV4 = requireDefined(decoded.snapshot.binaryAclV4, "binaryAclV4");
			expect(binaryAclV4.memberCount).toBe(64);
			expect(authorizeBinaryAclV4({ acl: binaryAclV4, action: "application-write", author: authorB })).toEqual({
				authorized: true,
				ok: true,
			});

			const restoredPayload = decodeCanonical(decoded.snapshot.canonicalV1PayloadBytes) as {
				application: RichTextState;
			};
			expect(getRichTextTombstoneCount(restoredPayload.application)).toBe(0);
			expect(getRichTextVisibleText(restoredPayload.application)).toBe(preCompactText);
			expect(resolveRichTextMarks(restoredPayload.application)).toEqual(preCompactMarks);

			// Codex Pass 1 regression: releasing a scope handle invalidates it so a stale cancel()
			// rejects fail-closed and CANNOT delete chunks belonging to a reopened scope!
			await scope.release();
			await expect(scope.status()).rejects.toMatchObject({ code: "closed" });
			await expect(scope.cancel()).rejects.toMatchObject({ code: "closed" });
			expect(() => scope.verificationQuarantine.open(new AbortController().signal)).toThrow(/closed/i);

			const reopened = await opfsQuarantineStore.openScope(fixtureV2.declaration);
			try {
				const reopenedStatus = await reopened.status();
				expect(reopenedStatus.kind).toBe("verified");
				expect(reopenedStatus.missingIndices).toEqual([]);
			} finally {
				await reopened.release();
			}
		} finally {
			await transferOwner.close();
			await scope.release();
			await opfsQuarantineStore.close();
		}
		expect(mockOpfs.heldLocks.size).toBe(0);
	});

	it("composes 13c Chat v6 canonicalStateBytes() continuation cache preservation with 13b Columnar Snapshot v2", async () => {
		const objectId = "creator:w3-chat-v6-columnar";
		const aclV3 = makeLatchedAcl(objectId, 0, 8);
		const v6 = openShippingChatCatalogs().shared;
		const app = (await createShippingV3ChatApplication({
			blueprintDigest: v6.blueprintDigest,
			catalog: v6.catalog,
			exactCanonicalGenesisLatchedAclBytes: encodeCanonical(aclV3),
		})) as V3RoomApplication<ShippingChatProjection> & {
			foldAcceptedOperations: NonNullable<V3RoomApplication<ShippingChatProjection>["foldAcceptedOperations"]>;
		};

		let projection = app.projectAcceptedOperations({ authenticatedBase: undefined, currentEpochOperations: [] });
		let seq = 0;
		const ops: V3RoomAcceptedOperation[] = [];
		for (let i = 0; i < 40; i += 1) {
			const author = requireDefined(aclV3.members[i % aclV3.members.length], "aclV3 member").author;
			seq += 1;
			ops.push(
				Object.freeze({
					author,
					authorSequence: seq,
					logicalTime: seq,
					operation: Object.freeze({
						action: "message",
						clientOperationId: `w3-msg-${seq}`,
						displayTimeMs: 1_791_662_400_000 + seq * 1000,
						text: `Wave 3 chat message #${seq} from lane ${i % aclV3.members.length}`,
					}),
					operationCount: 1,
					operationIndex: 0,
					vertexDigest: detHex32(`w3-chat-vertex:${seq}`),
				}) as V3RoomAcceptedOperation
			);
		}
		projection = app.foldAcceptedOperations({ operations: ops, projection });
		expect(projection.messages).toHaveLength(40);

		// Export canonicalStateBytes() (Track 13c fix preserves continuation WeakMap proofs!).
		const exportedBytes = requireDefined(app.migration, "app.migration").canonicalStateBytes(projection);
		const exportedState = decodeCanonical(exportedBytes);

		// Wrap Chat v6 state in a snapshot and transcode through Track 13b Columnar Snapshot v2.
		const anchor = detHex32("w3-chat-anchor");
		const archiveIndexRoot = detHex32("w3-chat-archive");
		const successorAcl = makeLatchedAcl(objectId, 1, 8);
		const v1Bytes = encodeCanonical({
			acl: successorAcl,
			anchor,
			application: exportedState,
			archiveIndexRoot,
			blueprintDigest: v6.blueprintDigest,
			epoch: 0,
			kind: "drp-snapshot-payload",
			objectId,
			protocolMajor: 3,
			schemaVersion: 1,
		});
		const v2Encoded = encodeColumnarSnapshotV2({
			acl: successorAcl,
			anchor,
			application: exportedState,
			archiveIndexRoot,
			blueprintDigest: v6.blueprintDigest,
			epoch: 0,
			objectId,
		});
		expect(v2Encoded.compressedBytes.byteLength).toBeLessThan(v1Bytes.byteLength);

		const decoded = decodeColumnarSnapshotV2(v2Encoded.compressedBytes, {
			expectedAclDigest: v2Encoded.canonicalAclV3Digest,
			expectedPayloadDigest: Buffer.from(hashDomain("ts-drp/snapshot-payload/v3", v2Encoded.compressedBytes)).toString(
				"hex"
			),
			expectedSchemaVersion: 2,
			expectedStateDigest: v2Encoded.applicationStateDigest,
		});
		expect(decoded.ok).toBe(true);
		if (!decoded.ok) throw new Error(decoded.reason);
		expect(compareBytes(decoded.snapshot.canonicalV1PayloadBytes, v1Bytes)).toBe(0);

		// Follow-up single-lane fold AFTER canonicalStateBytes() remains consistent and preserves valid projection.
		seq += 1;
		const postExportProjection = app.foldAcceptedOperations({
			operations: [
				Object.freeze({
					author: requireDefined(aclV3.members[0], "aclV3.members[0]").author,
					authorSequence: seq,
					logicalTime: seq,
					operation: Object.freeze({
						action: "message",
						clientOperationId: `w3-msg-${seq}`,
						displayTimeMs: 1_791_662_400_000 + seq * 1000,
						text: "Post-export continuation fast-path message",
					}),
					operationCount: 1,
					operationIndex: 0,
					vertexDigest: detHex32(`w3-chat-vertex:${seq}`),
				}) as V3RoomAcceptedOperation,
			],
			projection,
		});
		expect(postExportProjection.messages).toHaveLength(41);
		expect(requireDefined(postExportProjection.messages[40], "postExportProjection.messages[40]").text).toBe(
			"Post-export continuation fast-path message"
		);
	});

	it("enforces OPFS distinct room files, read-hold synchronous re-check before writes, rebase target persistence under lock, and closed-room control-frame consumption", async () => {
		const dir = mkdtempSync(join(tmpdir(), "w3-live-wiring-reg-"));
		tempDirs.push(dir);
		const mockOpfs = createMockOpfsSahpoolEngine(dir);
		setOpfsSqliteTestEngineForTests(mockOpfs.engine);

		// 1. Distinct OPFS room databases map to distinct slug-backed files on disk,
		//    and --ahe suffix normalizes consistently across existence checks and opens!
		await prepareOpfsBrowserRoomDatabase({ databaseName: "room-alpha" });
		await prepareOpfsBrowserRoomDatabase({ databaseName: "room-beta" });
		expect(mockOpfs.filePathFor("room-alpha")).not.toBe(mockOpfs.filePathFor("room-beta"));
		expect(existsSync(mockOpfs.filePathFor("room-alpha"))).toBe(true);
		expect(existsSync(mockOpfs.filePathFor("room-beta"))).toBe(true);
		expect(await opfsRoomDirectoryExists("room-alpha--ahe")).toBe(true);
		expect(opfsRoomIdentity("room-alpha--ahe").slug).toBe(opfsRoomIdentity("room-alpha").slug);

		// Codex Pass 3 regression: v3-richtext.v1 descriptor batchableOperationActions are strictly ascending.
		const rtDesc = createV3RichTextDescriptor();
		for (let i = 1; i < rtDesc.batchableOperationActions.length; i += 1) {
			const prevAction = requireDefined(rtDesc.batchableOperationActions[i - 1], "prev action");
			const currAction = requireDefined(rtDesc.batchableOperationActions[i], "curr action");
			expect(prevAction < currAction).toBe(true);
		}

		// 2. Read-hold recheck: a write waiting on an exclusive tx or read hold MUST NOT commit
		//    while a newly acquired NativeReadReservation is active!
		const session = await acquireOpfsRoomSession("room-alpha");
		try {
			const firstHold = await session.acquireNativeReadReservation("journal", {
				objectId: "room:alpha",
			});
			let writeCommitted = false;
			const pendingWrite = session.runWrite(["journal"], () => {
				writeCommitted = true;
			});

			// Acquire a second read hold before releasing the first; write must still wait!
			const secondHold = await session.acquireNativeReadReservation("journal", {
				objectId: "room:alpha",
			});
			await firstHold.release();
			await new Promise((r) => setTimeout(r, 40));
			expect(writeCommitted).toBe(false);
			await expect(secondHold.check()).resolves.toBeUndefined();

			// After releasing secondHold, the write commits cleanly.
			await secondHold.release();
			await pendingWrite;
			expect(writeCommitted).toBe(true);
		} finally {
			session.releaseRef();
		}

		// 3. Rebase target backend persistence under lock & incompatible backend mismatch guard:
		//    Opening a new target inheriting an existing OPFS rebase source persists the target OPFS room
		//    BEFORE releasing navigator.locks; rebasing an existing OPFS target from an existing IDB source refuses!
		let targetExistedInsideLock = false;
		const prevNavigator = globalThis.navigator;
		const prevIndexedDB = globalThis.indexedDB;
		Object.defineProperty(globalThis, "navigator", {
			configurable: true,
			value: {
				locks: {
					async request(_name: string, _opts: unknown, cb: () => Promise<unknown>) {
						const res = await cb();
						targetExistedInsideLock = await opfsRoomDirectoryExists("room-rebase-target");
						return res;
					},
				},
			},
		});
		try {
			await createV3RoomSession({
				application: {} as never,
				databaseName: "room-rebase-target",
				networkNode: {} as never,
				objectId: "room:rebase",
				peerId: "peer:rebase",
				rebaseSourceStorage: { databaseName: "room-alpha" },
			}).catch(() => undefined);
			expect(targetExistedInsideLock).toBe(true);

			// Incompatible backend mismatch: existing OPFS room-alpha rebasing from existing IDB room must fail closed!
			Object.defineProperty(globalThis, "indexedDB", {
				configurable: true,
				value: {
					databases: () => Promise.resolve([{ name: "legacy-idb-source", version: 7 }]),
				},
			});
			await expect(
				createV3RoomSession({
					application: {} as never,
					databaseName: "room-alpha",
					networkNode: {} as never,
					objectId: "room:rebase",
					peerId: "peer:rebase",
					rebaseSourceStorage: { databaseName: "legacy-idb-source" },
				})
			).rejects.toMatchObject({ code: "OPFS_BACKEND_MISMATCH" });

			// Codex Pass 7 regression: existing OPFS room paired with existing IDB separate issuanceDatabaseName must fail closed!
			await expect(
				createV3RoomSession({
					application: {} as never,
					databaseName: "room-alpha",
					issuanceDatabaseName: "legacy-idb-source",
					networkNode: {} as never,
					objectId: "room:rebase",
					peerId: "peer:rebase",
				})
			).rejects.toMatchObject({ code: "OPFS_BACKEND_MISMATCH" });

			// Codex Pass 12 regression: uncoordinated OPFS/IDB backend selection without navigator.locks must fail closed!
			Object.defineProperty(globalThis, "navigator", { configurable: true, value: undefined });
			await expect(
				createV3RoomSession({
					application: {} as never,
					databaseName: "room-uncoordinated",
					networkNode: {} as never,
					objectId: "room:uncoordinated",
					peerId: "peer:uncoordinated",
				})
			).rejects.toMatchObject({ code: "OPFS_UNSUPPORTED" });
		} finally {
			Object.defineProperty(globalThis, "indexedDB", { configurable: true, value: prevIndexedDB });
			Object.defineProperty(globalThis, "navigator", { configurable: true, value: prevNavigator });
		}

		// 4. Codex Pass 2 OPFS quarantine hardening: immutable recovery certificate custody & stale incarnation guard!
		const qStore = await createOpfsBrowserRoomSnapshotQuarantineStore({ databaseName: "room-beta" });
		try {
			const acl = makeLatchedAcl("room:beta", 1, 4);
			const payload = encodeCanonical({
				acl,
				anchor: detHex32("beta-anchor"),
				application: { ok: true },
				archiveIndexRoot: detHex32("beta-archive"),
				blueprintDigest: detHex32("beta-bp"),
				epoch: 0,
				kind: "drp-snapshot-payload",
				objectId: "room:beta",
				protocolMajor: 3,
				schemaVersion: 1,
			});
			const tx = encodeSnapshotTransfer({
				aclDigest: Buffer.from(hashDomain("ts-drp/latched-acl/v3", encodeCanonical(acl))).toString("hex"),
				anchor: detHex32("beta-anchor"),
				epoch: 0,
				exactCanonicalPayloadBytes: payload,
				objectId: "room:beta",
				profile: SNAPSHOT_PROFILE,
				schemaVersion: 1,
				stateDigest: Buffer.from(hashDomain("ts-drp/state/v3", encodeCanonical({ ok: true }))).toString("hex"),
			});
			const fix = makeQuarantineFixtureFromTransfer("room:beta", 0, detHex32("beta-anchor"), tx);

			const fixChunk0Desc = requireDefined(fix.declaration.chunks[0], "fix.declaration.chunks[0]");
			const fixChunk0Bytes = requireDefined(fix.chunks[0], "fix.chunks[0]");

			// Stale incarnation guard: handle1 writes chunk 0 (materializing incarnation A), handle2 cancels
			// and re-opens incarnation B; stale unreleased handle1 MUST fail with stale-scope!
			const handle1 = await qStore.openScope(fix.declaration);
			const p1 = handle1.verificationQuarantine.open(new AbortController().signal);
			await p1.write(fixChunk0Desc, fixChunk0Bytes);
			await p1.discard();
			const handle2 = await qStore.openScope(fix.declaration);
			await handle2.cancel();
			await handle2.release();
			const handle3 = await qStore.openScope(fix.declaration);
			const p3 = handle3.verificationQuarantine.open(new AbortController().signal);
			await p3.write(fixChunk0Desc, fixChunk0Bytes);
			await p3.discard();

			await expect(handle1.cancel()).rejects.toMatchObject({ code: "stale-scope" });
			await expect(handle1.status()).rejects.toMatchObject({ code: "stale-scope" });
			await handle1.release();

			// Verify handle3's incarnation B survived untouched and verify immutable recovery certificate custody!
			const transfer = createV3SnapshotTransferOwner({
				transport: new ScriptedSnapshotChunkPort(fix, new Map([["peer:c", "honest"]])),
			});
			try {
				await transfer.receiveBytes({
					acceptedSchemaVersions: [1],
					authorization: snapshotPeerAuthorization(["peer:c"]),
					descriptors: fix.declaration.chunks,
					exactCanonicalManifestBytes: fix.declaration.exactCanonicalManifestBytes,
					expectedManifestDigest: fix.manifestDigest,
					peers: ["peer:c"],
					quarantine: handle3,
				});
				const certA = new Uint8Array([1, 2, 3, 4]);
				const certB = new Uint8Array([9, 8, 7, 6]);
				// Codex Pass 9 regression: writing to an already-verified scope rejects with code="closed"
				// without poisoning the verified scope!
				const verifiedPort = handle3.verificationQuarantine.open(new AbortController().signal);
				try {
					const badBytes = new Uint8Array(fixChunk0Bytes);
					badBytes[0] ^= 0xff;
					await expect(verifiedPort.write(fixChunk0Desc, badBytes)).rejects.toMatchObject({
						code: "closed",
					});
					expect((await handle3.status()).kind).toBe("verified");
				} finally {
					await verifiedPort.discard();
				}
				await handle3.retainForRecovery({ exactReceivedCertificateBytes: certA });
				// Idempotent re-retain with identical bytes succeeds; different cert MUST throw conflict!
				await expect(handle3.retainForRecovery({ exactReceivedCertificateBytes: certA })).resolves.toBeUndefined();
				await expect(handle3.retainForRecovery({ exactReceivedCertificateBytes: certB })).rejects.toMatchObject({
					code: "conflict",
				});

				// Codex Pass 3 regression: shared recovery locks across sibling store facades AND
				// released recovery reader invalidation!
				const qStorePeer = await createOpfsBrowserRoomSnapshotQuarantineStore({ databaseName: "room-beta" });
				try {
					const acquireRecoveryRead = requireDefined(qStore.acquireRecoveryRead, "qStore.acquireRecoveryRead");
					const acquireQStoreExclusion = requireDefined(
						qStore.acquireRecoveryRetirementExclusion,
						"qStore.acquireRecoveryRetirementExclusion"
					);
					const acquirePeerExclusion = requireDefined(
						qStorePeer.acquireRecoveryRetirementExclusion,
						"qStorePeer.acquireRecoveryRetirementExclusion"
					);
					const readAcq = await acquireRecoveryRead.call(qStore, fix.declaration);
					expect(readAcq.kind).toBe("present");
					if (readAcq.kind !== "present") throw new Error("expected present recovery read");
					// Sibling facade MUST NOT acquire retirement exclusion while qStore holds recovery read!
					await expect(
						acquirePeerExclusion.call(qStorePeer, { scopes: [fix.declaration.scope] })
					).rejects.toMatchObject({ code: "recovery-owned" });
					// Reading while held succeeds; reading after release() MUST fail closed!
					expect(await readAcq.reader.read(fixChunk0Desc)).toBeDefined();
					await readAcq.reader.release();
					await expect(readAcq.reader.read(fixChunk0Desc)).rejects.toMatchObject({
						code: "closed",
					});

					// Overlapping retirement exclusion across sibling facades MUST fail closed!
					const ex1 = await acquireQStoreExclusion.call(qStore, { scopes: [fix.declaration.scope] });
					try {
						await expect(
							acquirePeerExclusion.call(qStorePeer, { scopes: [fix.declaration.scope] })
						).rejects.toMatchObject({ code: "recovery-owned" });

						// Codex Pass 4 regression: closing sibling qStorePeer MUST NOT clear qStore's active exclusion!
						await qStorePeer.close();
						await expect(
							acquireQStoreExclusion.call(qStore, { scopes: [fix.declaration.scope] })
						).rejects.toMatchObject({ code: "recovery-owned" });
					} finally {
						await ex1.release();
					}
				} finally {
					await qStorePeer.close();
				}

				// Codex Pass 4 regression: deferred exclusive write tx rollback discards uncommitted changes cleanly!
				const txSession = await acquireOpfsRoomSession("room-beta");
				try {
					const beforeCount = Number(
						txSession.runReadSync((db) => db.prepare("SELECT COUNT(*) AS c FROM snapshot_scopes_v2").get())?.c ?? 0
					);
					const tx = await txSession.beginExclusiveWriteTransaction(["snapshot"]);
					tx.db.prepare("DELETE FROM snapshot_scopes_v2").run();
					tx.rollback();
					const afterRollbackCount = Number(
						txSession.runReadSync((db) => db.prepare("SELECT COUNT(*) AS c FROM snapshot_scopes_v2").get())?.c ?? 0
					);
					expect(afterRollbackCount).toBe(beforeCount);
				} finally {
					txSession.releaseRef();
				}

				// Codex Pass 5 & 6 regression: concurrent OPFS issuance store close() is idempotent,
				// releases ref once, AND releases its owned native read reservations so writes are never blocked!
				const issA = await createOpfsBrowserRoomDurableIssuanceStore({ databaseName: "room-beta" });
				const issB = await createOpfsBrowserRoomDurableIssuanceStore({ databaseName: "room-beta" });
				try {
					const issHold = await (
						issA as unknown as {
							acquireNativeReadReservation(input: Readonly<{ objectId: string }>): Promise<{
								check(): Promise<void>;
								release(): Promise<void>;
							}>;
						}
					).acquireNativeReadReservation({ objectId: "room:beta" });
					await Promise.all([issA.close(), issA.close()]);
					// Hold owned by closed issA MUST be invalidated and released!
					await expect(issHold.check()).rejects.toThrow(/NATIVE_READ_RESERVATION_RELEASED/);
					// Sibling issB MUST remain open and readable after double close of issA!
					const lineage = await issB.readLineage({ author: detHex32("pass5-author"), objectId: "room:beta" });
					expect(lineage.next).toBe(0);
				} finally {
					await issB.close();
				}

				// Codex Pass 7 regression: truncated chunk rejected fail-closed & conflicting manifest for same (objectId, epoch, anchor) rejected!
				const altPayload = encodeCanonical({
					acl,
					anchor: detHex32("beta-anchor"),
					application: { ok: false },
					archiveIndexRoot: detHex32("beta-archive"),
					blueprintDigest: detHex32("beta-bp"),
					epoch: 0,
					kind: "drp-snapshot-payload",
					objectId: "room:beta",
					protocolMajor: 3,
					schemaVersion: 1,
				});
				const altTx = encodeSnapshotTransfer({
					aclDigest: Buffer.from(hashDomain("ts-drp/latched-acl/v3", encodeCanonical(acl))).toString("hex"),
					anchor: detHex32("beta-anchor"),
					epoch: 0,
					exactCanonicalPayloadBytes: altPayload,
					objectId: "room:beta",
					profile: SNAPSHOT_PROFILE,
					schemaVersion: 1,
					stateDigest: Buffer.from(hashDomain("ts-drp/state/v3", encodeCanonical({ ok: false }))).toString("hex"),
				});
				const altFix = makeQuarantineFixtureFromTransfer("room:beta", 0, detHex32("beta-anchor"), altTx);
				await expect(qStore.openScope(altFix.declaration)).rejects.toMatchObject({ code: "conflict" });

				const freshAnchor = detHex32("beta-anchor-trunc");
				const truncPayload = encodeCanonical({
					acl,
					anchor: freshAnchor,
					application: { ok: "trunc" },
					archiveIndexRoot: detHex32("beta-archive"),
					blueprintDigest: detHex32("beta-bp"),
					epoch: 1,
					kind: "drp-snapshot-payload",
					objectId: "room:beta",
					protocolMajor: 3,
					schemaVersion: 1,
				});
				const truncTx = encodeSnapshotTransfer({
					aclDigest: Buffer.from(hashDomain("ts-drp/latched-acl/v3", encodeCanonical(acl))).toString("hex"),
					anchor: freshAnchor,
					epoch: 1,
					exactCanonicalPayloadBytes: truncPayload,
					objectId: "room:beta",
					profile: SNAPSHOT_PROFILE,
					schemaVersion: 1,
					stateDigest: Buffer.from(hashDomain("ts-drp/state/v3", encodeCanonical({ ok: "trunc" }))).toString("hex"),
				});
				const truncFix = makeQuarantineFixtureFromTransfer("room:beta", 1, freshAnchor, truncTx);
				const truncScope = await qStore.openScope(truncFix.declaration);
				const truncPort = truncScope.verificationQuarantine.open(new AbortController().signal);
				const truncChunk0Desc = requireDefined(truncFix.declaration.chunks[0], "truncFix.declaration.chunks[0]");
				const truncChunk0Bytes = requireDefined(truncFix.chunks[0], "truncFix.chunks[0]");
				try {
					await expect(
						truncPort.write(truncChunk0Desc, new Uint8Array(truncChunk0Bytes.subarray(0, 1)))
					).rejects.toMatchObject({ code: "malformed-input" });

					// Codex Pass 8 regression: conflicting chunk write poisons temporary quarantine scope!
					await truncPort.write(truncChunk0Desc, truncChunk0Bytes);
					const conflictingChunk = new Uint8Array(truncChunk0Bytes);
					conflictingChunk[0] ^= 0xff;
					await expect(truncPort.write(truncChunk0Desc, conflictingChunk)).rejects.toMatchObject({
						code: "conflict",
					});
					const poisonedStatus = await truncScope.status();
					expect(poisonedStatus.kind).toBe("poisoned");
				} finally {
					await truncPort.discard();
					await truncScope.release();
				}

				// Codex Pass 6 regression: snapshot retirement control read uses snapshotRetirementContract.createRead()
				// so release() revokes custody cleanly!
				const retRead = await requireDefined(qStore.acquireRetirementControl, "qStore.acquireRetirementControl").call(
					qStore,
					{ objectId: "room:beta" }
				);
				await retRead.release();
				await expect(
					retRead.abortPrepared({
						decisionDigest: detHex32("d"),
						sourceProofDigest: detHex32("s"),
					})
				).rejects.toMatchObject({ code: "stale-scope" });
			} finally {
				await transfer.close();
				await handle3.release();
			}
		} finally {
			await qStore.close();
		}

		// 5. Track 13a NodeRoomNetworkAdapter consumes stale closed-room history control frames cleanly.
		const enqueued: string[] = [];
		const fakeNetworkNode = {
			peerId: "peer:w3-local",
			sendMessage: () => Promise.resolve(undefined),
			subscribeToPeerDisconnects: () => () => undefined,
			subscribeToPeerConnects: () => () => undefined,
		};
		const adapter = new NodeRoomNetworkAdapter(fakeNetworkNode as never);
		const staleRoomMessage = Message.create({
			data: new Uint8Array([1, 2, 3]),
			objectId: "/ts-drp/room-history/1/closed-room-epoch-0",
			sender: "peer:remote",
			type: MessageType.MESSAGE_TYPE_CUSTOM,
		});
		const handled = adapter.route(staleRoomMessage, "peer:remote", (msg: Message) => {
			enqueued.push(msg.objectId);
		});
		expect(handled).toBe(true);
		expect(enqueued).toEqual([]);
	});

	it("binds OPFS room retirement acquisitions and transitions to the session transaction (Codex Pass 11)", async () => {
		const dir = mkdtempSync(join(tmpdir(), "w3-retire-tx-"));
		tempDirs.push(dir);
		const mockOpfs = createMockOpfsSahpoolEngine(dir);
		setOpfsSqliteTestEngineForTests(mockOpfs.engine);
		const databaseName = "w3-retirement-tx-rollback";
		const objectId = `room-retire:${"a".repeat(32)}` as StorageObjectId;
		await prepareOpfsBrowserRoomDatabase({ databaseName });

		const aheStore = await createOpfsBrowserRoomAheDurableStore({ databaseName });
		const voteStore = await openOpfsBrowserRoomSealVoteStore({ databaseName });
		try {
			const generationId = "b".repeat(64) as never;
			const bytes = Uint8Array.of(1, 2, 3);
			const digestRes = digestBlob(bytes);
			if (!digestRes.ok) throw new Error(digestRes.reason);
			const digest = digestRes.value;
			expect(
				(
					await aheStore.beginGeneration({
						objectId,
						generationId,
						baseExpectedHead: { kind: "none", objectId },
						closure: [{ digest, byteLength: bytes.length }],
					})
				).ok
			).toBe(true);
			expect((await aheStore.putCachedBlob({ objectId, generationId, digest, bytes })).ok).toBe(true);
			expect((await aheStore.promoteReference({ objectId, generationId, digest })).ok).toBe(true);
			expect((await aheStore.completeGeneration({ objectId, generationId })).ok).toBe(true);
			const swapped = await aheStore.swapHead({
				objectId,
				generationId,
				expectedHead: { kind: "none", objectId },
			});
			if (!swapped.ok) throw new Error(swapped.reason);
			const head = swapped.value.head;
			const generation = {
				objectId,
				generationId,
				state: "Adopted" as const,
				baseExpectedHead: { kind: "none" as const, objectId },
				closureDigest: head.closureDigest,
				closure: [{ digest, byteLength: bytes.length }],
			};
			const recordDigestRes = digestBlob(encodeGenerationRecordV1(generation));
			if (!recordDigestRes.ok) throw new Error(recordDigestRes.reason);
			const preparation: AheRetirementPreparation = {
				head,
				floorEpoch: 2,
				floorAnchor: "c".repeat(64),
				decisionDigest: "d".repeat(64),
				sourceProofDigest: "e".repeat(64),
				generationRecordDigests: [recordDigestRes.value],
				snapshotScopes: [],
				protectedIndices: [],
				retireIndices: [],
				domains: Array.from(
					{ length: 8 },
					(_, index) =>
						[2 ** index, new Uint8Array(32), new Uint8Array(32), 0, new Uint8Array(32), new Uint8Array(32), 0] as const
				),
			};
			const generations = {
				recordDigests: [recordDigestRes.value],
				identities: [{ generationId, identityDigest: aheRetirementGenerationIdentity(generation) }],
				protectedIndices: [0],
				retireIndices: [],
			};

			// 1. Concurrent acquisitions coalesce onto ONE transaction without deadlock (Codex Pass 12)
			//    and abort rolls back AHE + Issuance + Signing mutations cleanly!
			const abortedSession = await openOpfsBrowserRoomRetirement({ databaseName });
			const [aheRead, issuanceRead, signingRead] = await Promise.all([
				abortedSession.acquireAhe(aheStore, objectId),
				abortedSession.acquireIssuance({ objectId }),
				abortedSession.acquireSigning({ objectId }, true, voteStore.store),
			]);
			expect(aheRead.ok).toBe(true);
			if (!aheRead.ok) throw new Error(aheRead.reason);
			expect((await aheRead.value.prepareBound({ preparation, generations })).ok).toBe(true);

			await issuanceRead.prepareFence({
				throughEpoch: 3,
				decisionDigest: "d".repeat(64),
				sourceProofDigest: "e".repeat(64),
				protectedRecords: [],
			});

			expect(
				(
					await signingRead.prepareFence({
						throughEpoch: 3,
						protectedEpochs: [],
						decisionDigest: "d".repeat(64),
						sourceProofDigest: "e".repeat(64),
					})
				).ok
			).toBe(true);

			await abortedSession.abort(new Error("test abort"));

			// Nothing from the aborted retirement session may be persisted!
			const readRetirementImage = requireDefined(aheStore.readRetirementImage, "aheStore.readRetirementImage");
			expect(await readRetirementImage.call(aheStore, objectId)).toEqual({ ok: false, reason: "INVALID_ARGUMENT" });
			const verifySession = await openOpfsBrowserRoomRetirement({ databaseName });
			try {
				const freshSigning = await verifySession.acquireSigning({ objectId }, true, voteStore.store);
				expect(freshSigning.control.active).toBeNull();
				expect(freshSigning.control.revision).toBe(0);
				await freshSigning.release();
			} finally {
				await verifySession.abort();
			}

			// 2. Commit persists AHE prepare + commit atomically, and checkpoint invalidates pre-checkpoint read handles.
			const committedSession = await openOpfsBrowserRoomRetirement({ databaseName });
			const prepRead = await committedSession.acquireAhe(aheStore, objectId);
			if (!prepRead.ok) throw new Error(prepRead.reason);
			expect((await prepRead.value.prepareBound({ preparation, generations })).ok).toBe(true);
			const staleRead = await committedSession.acquireAhe(aheStore, objectId);
			if (!staleRead.ok) throw new Error(staleRead.reason);
			expect(staleRead.value.control.active).not.toBeNull();
			await committedSession.checkpoint();
			// Read acquired before checkpoint() must refuse mutation after checkpoint().
			expect(
				await staleRead.value.commitPrepared({
					decisionDigest: "d".repeat(64),
					sourceProofDigest: "e".repeat(64),
				})
			).toEqual({ ok: false, reason: "READ_STALE_ROLE_VIEW" });

			const commitRead = await committedSession.acquireAhe(aheStore, objectId);
			if (!commitRead.ok) throw new Error(commitRead.reason);
			expect(
				(
					await commitRead.value.commitPrepared({
						decisionDigest: "d".repeat(64),
						sourceProofDigest: "e".repeat(64),
					})
				).ok
			).toBe(true);
			await committedSession.commit();

			const persisted = await readRetirementImage.call(aheStore, objectId);
			expect(persisted.ok).toBe(true);
			if (persisted.ok) {
				expect(persisted.value.control.active).toBeNull();
				expect(persisted.value.control.completed?.throughEpoch).toBe(2);
				expect(persisted.value.control.completed?.decisionDigest).toBe("d".repeat(64));
			}

			// 3. Codex Pass 12 regression: OPFS live journal distinguishes wrong-scope from not-installed!
			const journalStore = await createOpfsBrowserRoomLiveJournalStore({ databaseName });
			try {
				const material = createLiveJournalMaterial();
				const wrongAnchor = detHex32("wrong-anchor");
				const installed = await journalStore.installGenesis({
					objectId: material.objectId,
					exactCanonicalAnchorPreimageBytes: new Uint8Array(material.anchorBytes),
					detachedAnchorSignature: new Uint8Array(material.signature),
					exactCanonicalParametersCarrierBytes: new Uint8Array(material.parametersBytes),
				});
				expect(installed.ok).toBe(true);
				expect(
					await journalStore.readiness({ scope: { objectId: material.objectId, epoch: 0, anchorDigest: wrongAnchor } })
				).toEqual({
					ok: false,
					kind: "wrong-scope",
				});
				expect(
					await journalStore.readiness({ scope: { objectId: material.objectId, epoch: 1, anchorDigest: wrongAnchor } })
				).toEqual({
					ok: true,
					ready: false,
					kind: "not-installed",
				});
			} finally {
				await journalStore.close();
			}

			// 4. Codex Pass 14 regression: compareAndMarkOutboxPublished rejects never-issued addresses!
			const issuanceStore = await createOpfsBrowserRoomDurableIssuanceStore({ databaseName });
			try {
				await expect(
					issuanceStore.compareAndMarkOutboxPublished({
						scope: { objectId, author: "author:never" },
						authorSequence: 0,
						digest: new Uint8Array(32).fill(1),
					})
				).rejects.toThrow(/never been issued/i);
			} finally {
				await issuanceStore.close();
			}

			// 5. Track 14a regression: state='poisoned' conflict during smallSnapshotBatch
			// persists durably even after smallBatch.abort(), while clean transfer.receiveBytes
			// batches all chunk writes + complete() into 1 strict COMMIT and repeat retainForRecovery is 0 COMMITs!
			const snapStore = await createOpfsBrowserRoomSnapshotQuarantineStore({ databaseName });
			const miSession = await acquireOpfsRoomSession(databaseName);
			try {
				const acl = makeLatchedAcl("room:poison-w4", 1, 2);
				const payload = encodeCanonical({ epoch: 1, room: "poison-w4" });
				const tx = encodeSnapshotTransfer({
					aclDigest: Buffer.from(hashDomain("ts-drp/latched-acl/v3", encodeCanonical(acl))).toString("hex"),
					anchor: detHex32("poison-w4-anchor"),
					epoch: 1,
					exactCanonicalPayloadBytes: payload,
					objectId: "room:poison-w4",
					profile: SNAPSHOT_PROFILE,
					schemaVersion: 1,
					stateDigest: Buffer.from(hashDomain("ts-drp/state/v3", encodeCanonical({ ok: true }))).toString("hex"),
				});
				const fix = makeQuarantineFixtureFromTransfer("room:poison-w4", 1, detHex32("poison-w4-anchor"), tx);
				const poisonChunk0Desc = requireDefined(fix.declaration.chunks[0], "fix.declaration.chunks[0]");
				const poisonChunk0Bytes = requireDefined(fix.chunks[0], "fix.chunks[0]");
				// Seed chunk 0 cleanly, then open a second handle under an armed member-install batch and inject conflicting bytes.
				const seedScope = await snapStore.openScope(fix.declaration);
				const seedPort = seedScope.verificationQuarantine.open(new AbortController().signal);
				await seedPort.write(poisonChunk0Desc, poisonChunk0Bytes);
				await seedPort.discard();
				await seedScope.release();

				const conflictScope = await snapStore.openScope(fix.declaration);
				const smallBatch = Reflect.get(
					conflictScope as object,
					Symbol.for("ts-drp.storage-browser.smallSnapshotBatch")
				) as { begin(): boolean; abort(): Promise<void> };
				expect(smallBatch.begin()).toBe(true);
				const conflictPort = conflictScope.verificationQuarantine.open(new AbortController().signal);
				const tampered = new Uint8Array(poisonChunk0Bytes);
				tampered[0] ^= 0x55;
				await conflictPort.write(poisonChunk0Desc, tampered);
				await smallBatch.abort();
				await conflictPort.discard();
				expect((await conflictScope.status()).kind).toBe("poisoned");
				await conflictScope.release();

				// Clean receive: openScope (1 COMMIT) + transfer.receiveBytes via smallSnapshotBatch (1 COMMIT)
				// + retainForRecovery (1 COMMIT), and idempotent repeat retainForRecovery performs 0 COMMITs!
				const cleanAcl = makeLatchedAcl("room:clean-w4", 2, 2);
				const cleanPayload = encodeCanonical({ epoch: 2, room: "clean-w4" });
				const cleanTx = encodeSnapshotTransfer({
					aclDigest: Buffer.from(hashDomain("ts-drp/latched-acl/v3", encodeCanonical(cleanAcl))).toString("hex"),
					anchor: detHex32("clean-w4-anchor"),
					epoch: 2,
					exactCanonicalPayloadBytes: cleanPayload,
					objectId: "room:clean-w4",
					profile: SNAPSHOT_PROFILE,
					schemaVersion: 1,
					stateDigest: Buffer.from(hashDomain("ts-drp/state/v3", encodeCanonical({ ok: true }))).toString("hex"),
				});
				const cleanFix = makeQuarantineFixtureFromTransfer("room:clean-w4", 2, detHex32("clean-w4-anchor"), cleanTx);
				mockOpfs.resetCommitCount();
				const cleanScope = await snapStore.openScope(cleanFix.declaration);
				expect(mockOpfs.commitCount).toBe(1);
				const cleanTransfer = createV3SnapshotTransferOwner({
					transport: new ScriptedSnapshotChunkPort(cleanFix, new Map([["peer:w4", "honest"]])),
				});
				try {
					mockOpfs.resetCommitCount();
					await cleanTransfer.receiveBytes({
						acceptedSchemaVersions: [1],
						authorization: snapshotPeerAuthorization(["peer:w4"]),
						descriptors: cleanFix.declaration.chunks,
						exactCanonicalManifestBytes: cleanFix.declaration.exactCanonicalManifestBytes,
						expectedManifestDigest: cleanFix.manifestDigest,
						peers: ["peer:w4"],
						quarantine: cleanScope,
					});
					// smallSnapshotBatch coalesces all chunk writes + complete() into ONE strict COMMIT!
					expect(mockOpfs.commitCount).toBe(1);
				} finally {
					await cleanTransfer.close();
				}
				const cert = new Uint8Array([0xaa, 0xbb, 0xcc, 0xdd]);
				mockOpfs.resetCommitCount();
				await cleanScope.retainForRecovery({ exactReceivedCertificateBytes: cert });
				expect(mockOpfs.commitCount).toBe(1);
				// Idempotent repeat retainForRecovery performs 0 COMMITs!
				mockOpfs.resetCommitCount();
				await cleanScope.retainForRecovery({ exactReceivedCertificateBytes: cert });
				expect(mockOpfs.commitCount).toBe(0);
				const lookedUp = await snapStore.lookupReceivedRecoveryCertificate({
					objectId: "room:clean-w4",
					epoch: 2,
					anchor: detHex32("clean-w4-anchor"),
				});
				expect(lookedUp).not.toBeNull();
				expect(compareBytes(requireDefined(lookedUp, "lookedUp").exactReceivedCertificateBytes, cert)).toBe(0);
				await cleanScope.release();
			} finally {
				await snapStore.close();
				miSession.releaseRef();
			}
		} finally {
			await Promise.all([aheStore.close(), voteStore.close()]);
		}
		expect(mockOpfs.heldLocks.size).toBe(0);
	});
});
