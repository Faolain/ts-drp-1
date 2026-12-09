/* eslint-disable @typescript-eslint/explicit-function-return-type -- Wave-3 integrated cross-boundary composition suite. */
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it } from "vitest";

import {
	applyRichTextOperation,
	buildAddMarkOp,
	buildDeleteOp,
	buildInsertOp,
	captureRelativeCursor,
	compactRichTextEpoch,
	createRichTextState,
	decodeRichTextCursorPayload,
	encodeRichTextCursorPayload,
	getRichTextTombstoneCount,
	getRichTextVisibleText,
	resolveRelativeCursor,
	resolveRichTextMarks,
	RICHTEXT_CURSOR_MAX_PAYLOAD_BYTES,
	type RichTextState,
} from "@ts-drp/blueprints";
import { compareBytes, decodeCanonical, encodeCanonical, hashDomain } from "@ts-drp/canonical";
import {
	createOpfsBrowserRoomSnapshotQuarantineStore,
	opfsRoomIdentity,
	OpfsSqliteError,
	prepareOpfsBrowserRoomDatabase,
	setOpfsSqliteTestEngineForTests,
	type SqliteSyncDb,
	type SqlParamValue,
	type SqlRow,
} from "@ts-drp/storage-browser/maintenance";
import { Message, MessageType } from "@ts-drp/types";

import { openShippingChatCatalogs } from "../examples/chat/src/chat-catalogs.js";
import {
	createShippingV3ChatApplication,
	type ShippingChatProjection,
} from "../examples/chat/src/v3-chat-application.js";
import { NodeRoomNetworkAdapter } from "../packages/node/src/room-network.js";
import { createV3SnapshotTransferOwner } from "../packages/node/src/snapshot-transfer.js";
import type { V3RoomAcceptedOperation, V3RoomApplication } from "../packages/node/src/v3-room.js";
import { authorizeBinaryAclV4 } from "../packages/protocol-v3/src/binary-acl-v4.js";
import {
	decodeColumnarSnapshotV2,
	encodeColumnarSnapshotV2,
} from "../packages/protocol-v3/src/columnar-snapshot-v2.js";
import type { LatchedAclGroup, LatchedAclSnapshot } from "../packages/protocol-v3/src/latched-acl.js";
import { encodeSnapshotTransfer } from "../packages/protocol-v3/src/snapshot-transfer.js";
import {
	ScriptedSnapshotChunkPort,
	snapshotPeerAuthorization,
} from "./fixtures/phase-4c-v3/snapshot-pull-transport.js";
import type { SnapshotQuarantineFixture } from "./fixtures/phase-4c-v3/snapshot-quarantine-contract.js";

const SNAPSHOT_PROFILE = Object.freeze({
	maxManifestBytes: 212_387 as const,
	maxSnapshotBytes: 268_435_456 as const,
	snapshotChunkBytes: 131_072 as const,
});

const tempDirs: string[] = [];

afterEach(() => {
	setOpfsSqliteTestEngineForTests(undefined);
	while (tempDirs.length > 0) {
		const dir = tempDirs.pop()!;
		rmSync(dir, { force: true, recursive: true });
	}
});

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

	const wrapDb = (roomPath: string, raw: DatabaseSync): SqliteSyncDb => {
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
				}
			},
		};
	};

	return {
		heldLocks,
		engine: {
			supported: true,
			async open(databaseName: string): Promise<SqliteSyncDb> {
				const id = opfsRoomIdentity(databaseName);
				if (heldLocks.has(id.roomPath)) {
					throw new OpfsSqliteError("OPFS_LOCK_CONTENTION", `Room ${id.roomPath} already locked`);
				}
				const raw = new DatabaseSync(join(rootDir, `${id.hashHex}.sqlite`));
				heldLocks.add(id.roomPath);
				existingDirs.add(id.roomPath);
				return wrapDb(id.roomPath, raw);
			},
			async directoryExists(databaseName: string): Promise<boolean> {
				return existingDirs.has(opfsRoomIdentity(databaseName).roomPath);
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
	return Object.freeze({
		chunks: transfer.chunks,
		declaration: Object.freeze({
			chunks: transfer.chunks.map((c) => c.descriptor),
			exactCanonicalManifestBytes: transfer.exactCanonicalManifestBytes,
			scope: Object.freeze({
				anchor,
				epoch,
				manifestDigest: transfer.manifestDigest,
				objectId,
			}),
			totalBytes: transfer.payloadBytes.byteLength,
		}),
		manifestDigest: transfer.manifestDigest,
		payloadBytes: transfer.payloadBytes,
		payloadDigest: transfer.payloadDigest,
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
		const authorA = aclV3.members[0]!.author;
		const authorB = aclV3.members[1]!.author;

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
		const compacted = compactRichTextEpoch(rt, epoch);
		expect(getRichTextTombstoneCount(compacted)).toBe(0);
		expect(getRichTextVisibleText(compacted)).toBe(preCompactText);
		expect(resolveRichTextMarks(compacted)).toEqual(preCompactMarks);

		// Verify Track 13c v4 ephemeral cursor framing stays within <= 32 B payload cap across compaction.
		const relCursor = captureRelativeCursor(rt, 7, 20, authorA, "alice", 1);
		const resolvedAfterCompact = resolveRelativeCursor(compacted, relCursor);
		const cursorBytes = encodeRichTextCursorPayload({
			anchor: resolvedAfterCompact.anchor,
			colorIndex: 1,
			displayName: "alice",
			epoch,
			head: resolvedAfterCompact.head,
		});
		expect(cursorBytes.byteLength).toBeLessThanOrEqual(RICHTEXT_CURSOR_MAX_PAYLOAD_BYTES);
		const decodedCursor = decodeRichTextCursorPayload(cursorBytes);
		expect(decodedCursor.displayName).toBe("alice");
		expect(decodedCursor.epoch).toBe(epoch);

		// 2. Track 13b: Encode canonical v1 snapshot payload containing 13c Rich-Text state + 64w successor ACL to Columnar v2.
		const v1PayloadObject = Object.freeze({
			acl: aclV3,
			anchor,
			application: compacted,
			archiveIndexRoot,
			blueprintDigest,
			epoch,
			kind: "drp-v3-snapshot-payload" as const,
			objectId,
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
		const opfsQuarantineStore = await createOpfsBrowserRoomSnapshotQuarantineStore({ databaseName: dbName });
		const scope = await opfsQuarantineStore.openScope(fixtureV2.declaration);
		const transport = new ScriptedSnapshotChunkPort(fixtureV2, new Map([["peer:creator", "honest"]]));
		const transferOwner = createV3SnapshotTransferOwner({ transport });

		try {
			// Default creator-adoption / governed-freeze boundary MUST reject schemaVersion: 2 when not opted in.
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
					reassembled.set(chunk!, offset);
					offset += chunk!.byteLength;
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
			expect(decoded.snapshot.binaryAclV4?.memberCount).toBe(64);
			expect(
				authorizeBinaryAclV4({ acl: decoded.snapshot.binaryAclV4!, action: "application-write", author: authorB })
			).toEqual({ authorized: true, ok: true });

			const restoredPayload = decodeCanonical(decoded.snapshot.canonicalV1PayloadBytes) as {
				application: RichTextState;
			};
			expect(getRichTextTombstoneCount(restoredPayload.application)).toBe(0);
			expect(getRichTextVisibleText(restoredPayload.application)).toBe(preCompactText);
			expect(resolveRichTextMarks(restoredPayload.application)).toEqual(preCompactMarks);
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
			const author = aclV3.members[i % aclV3.members.length]!.author;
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
		projection = app.foldAcceptedOperations({ previous: projection, newlyAcceptedOperations: ops });
		expect(projection.messages).toHaveLength(40);

		// Export canonicalStateBytes() (Track 13c fix preserves continuation WeakMap proofs!).
		const exportedBytes = app.canonicalStateBytes(projection);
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
			kind: "drp-v3-snapshot-payload",
			objectId,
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
			expectedPayloadDigest: Buffer.from(
				hashDomain("ts-drp/snapshot-payload/v3", v2Encoded.compressedBytes)
			).toString("hex"),
			expectedSchemaVersion: 2,
			expectedStateDigest: v2Encoded.applicationStateDigest,
		});
		expect(decoded.ok).toBe(true);
		if (!decoded.ok) throw new Error(decoded.reason);
		expect(compareBytes(decoded.snapshot.canonicalV1PayloadBytes, v1Bytes)).toBe(0);

		// Follow-up single-lane fold AFTER canonicalStateBytes() remains consistent and preserves valid projection.
		seq += 1;
		const postExportProjection = app.foldAcceptedOperations({
			previous: projection,
			newlyAcceptedOperations: [
				Object.freeze({
					author: aclV3.members[0]!.author,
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
		});
		expect(postExportProjection.messages).toHaveLength(41);
		expect(postExportProjection.messages[40]!.text).toBe("Post-export continuation fast-path message");
	});

	it("consumes stale closed-room history control frames in 13a NodeRoomNetworkAdapter without queue errors", async () => {
		const enqueued: string[] = [];
		const fakeNetworkNode = {
			peerId: "peer:w3-local",
			sendMessage: async () => undefined,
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
});
