/* eslint-disable @typescript-eslint/explicit-function-return-type -- Transparent fixture inference preserves native capability types. */
import { decodeCanonical, encodeCanonical, hashDomain } from "@ts-drp/canonical";
import type { DurableIssueCommit } from "@ts-drp/issuance-store";
import type { SnapshotChunkProtocolPort } from "@ts-drp/network/snapshot-transfer";
import { Message, MessageType, V3Envelope } from "@ts-drp/types";
import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, expect, it } from "vitest";

import { fakeNetwork } from "./fixtures/phase-4b-v3/live-snapshot.js";
import { ScriptedSnapshotChunkPort } from "./fixtures/phase-4c-v3/snapshot-pull-transport.js";
import {
	createV3RoomCreatorInviteMaterial,
	createV3RoomSession,
	type CreateV3RoomSessionInput,
	type V3RoomSession,
	waitForV3RoomStartupForDiagnostics,
} from "../examples/v3-room/src/index.js";
import { toCanvasWireOperation } from "../packages/blueprints/src/v3-canvas.js";
import { Keychain } from "../packages/keychain/src/keychain.js";
import { type CanvasProjection, createV3CanvasApplication } from "../packages/node/src/applications/canvas.js";
import { readCreatorSuccessorExport } from "../packages/node/src/creator-adoption.js";
import { parseStorageObjectId } from "../packages/storage/src/index.js";
import { createNodeRoomHeadAuthority } from "../packages/storage-node/src/room-head.js";
import { createNodeV3RoomStorageHost } from "../packages/storage-node/src/v3-room-host.js";

// Track 3c (rows 365-370): Node SQLite Single-DB Slice 14b Watermark Retirement.
// Verifies BOTH Creator AND Writer/Member on genuine Node SQLite + Ed25519 + Canvas:
// - Single SQLite room database file per role (NOT 5 separate store files).
// - Step-1 verified-fact room-retention ledger completes mature epochs in 1 atomic SQLite txn
//   with 0 fallbacks to 4-pass legacy reconciliation.
// - Exact semantic & bounded-window state equivalence vs Legacy 6-file Node host across >= 8 epochs.
// - Cold reopen reverifies durable state (G5) and tampered watermark/control bytes fail closed (G5/G8).
const directories = new Set<string>();
const rooms = new Set<V3RoomSession<CanvasProjection>>();
const heads = new Set<ReturnType<typeof createNodeRoomHeadAuthority>>();
const keychains = new Set<Keychain>();
const ports = new Set<SnapshotChunkProtocolPort>();
const hex = (bytes: Uint8Array): string => Buffer.from(bytes).toString("hex");
function required<Value>(value: Value | null | undefined): Value {
	if (value === undefined || value === null) throw new TypeError("NODE_14B_REQUIRED_FIXTURE_VALUE");
	return value;
}
const paint = (id: string, rgb: [number, number, number]) =>
	toCanvasWireOperation({ action: "paint", offset: [1, 1], rgb }, id);

afterEach(async () => {
	Reflect.deleteProperty(globalThis, "__warmProofEvent");
	const joined = await Promise.allSettled([...rooms].map((room) => room.close()));
	rooms.clear();
	const floorJoined = await Promise.allSettled([...heads].map((head) => head.close()));
	heads.clear();
	const portJoined = await Promise.allSettled([...ports].map((port) => port.close()));
	ports.clear();
	const keyJoined = await Promise.allSettled([...keychains].map((keychain) => keychain.stop()));
	keychains.clear();
	for (const directory of directories) rmSync(directory, { recursive: true, force: true });
	directories.clear();
	expect(
		[...joined, ...floorJoined, ...portJoined, ...keyJoined].filter((result) => result.status === "rejected"),
		"native admitted work and owners join"
	).toEqual([]);
});

type LayoutMode = "legacy-six-store" | "room-database";
type WarmEvent = Readonly<Record<string, unknown>>;

async function runMultiEpochRoom(layout: LayoutMode, epochs: number) {
	const directory = mkdtempSync(join(tmpdir(), `node-14b-${layout}-`));
	directories.add(directory);
	const creatorDir = join(directory, "creator");
	const writerDir = join(directory, "writer");
	const floorDir = join(directory, "floors");
	const { mkdirSync } = await import("node:fs");
	mkdirSync(creatorDir, { recursive: true });
	mkdirSync(writerDir, { recursive: true });
	mkdirSync(floorDir, { recursive: true });

	const creator = new Keychain({ private_key_seed: "node-14b-creator" });
	const writer = new Keychain({ private_key_seed: "node-14b-writer" });
	keychains.add(creator);
	keychains.add(writer);
	await Promise.all([creator.start(), writer.start()]);

	const application = createV3CanvasApplication(2, 2);
	const objectId = `creator:${hex(hashDomain("node-14b-object/v1", new TextEncoder().encode("fixed-seed"))).slice(0, 32)}`;
	const signers = [{ publicKey: creator.localAuthorId, signerId: "creator" }];
	const invite = await createV3RoomCreatorInviteMaterial({
		blueprintDigest: required(application.catalog.blueprintDigests[0]),
		exactCanonicalApplicationStateBytes: required(application.migration).canonicalStateBytes(
			application.projectAcceptedOperations({ authenticatedBase: undefined, currentEpochOperations: [] })
		),
		exactCanonicalLatchedAclBytes: encodeCanonical({
			epoch: 0,
			kind: "drp-v3-latched-acl",
			members: [
				{ author: creator.localAuthorId, finalityKey: creator.localAuthorId, groups: ["admin", "finality", "writer"] },
				{ author: writer.localAuthorId, finalityKey: null, groups: ["writer"] },
			].sort((a, b) => (a.author < b.author ? -1 : a.author > b.author ? 1 : 0)),
			objectId,
			permissionless: false,
			version: 1,
		}),
		exactCanonicalParametersCarrierBytes: encodeCanonical({
			maxDependencies: 16,
			maxEpochBytes: 8_388_608,
			maxEpochVertices: 8192,
			maxPendingBytes: 16_777_216,
			maxPendingEntries: 4096,
			maxSnapshotBytes: 268_435_456,
			snapshotChunkBytes: 131_072,
		}),
		exactCanonicalProfileBytes: encodeCanonical({
			cryptoSuiteId: "ed25519-sha256-v3",
			profileId: "creator-trusted-v1",
			quorum: 1,
			signers,
		}),
		exactCanonicalSignerSetBytes: encodeCanonical(signers),
		objectId,
		signGenesisAnchorDigest: (digest) => creator.signWithLocalAuthor(digest),
	});

	const makeHost = (dir: string, mode: "create" | "reopen" = "create") =>
		createNodeV3RoomStorageHost({
			directory: dir,
			initialization: () => mode,
			...(layout === "room-database" ? { storageLayout: "room-database" as const } : {}),
		} as Parameters<typeof createNodeV3RoomStorageHost>[0] & { storageLayout?: LayoutMode });

	const creatorHost = makeHost(creatorDir, "create");
	const writerHost = makeHost(writerDir, "create");

	const events: Array<{ role: string; event: WarmEvent }> = [];
	let activeRole = "init";
	Reflect.set(globalThis, "__warmProofEvent", (event: WarmEvent) => {
		if (event !== null && typeof event === "object") events.push({ role: activeRole, event });
	});

	const openRole = async (
		role: "creator" | "writer",
		host: ReturnType<typeof makeHost>,
		identity: Keychain,
		floorMode: "create" | "reopen" = "create"
	) => {
		const floor = createNodeRoomHeadAuthority({
			filename: join(floorDir, `${role}-floor.sqlite`),
			initialization: { kind: floorMode },
		});
		heads.add(floor);
		let ingress: ((message: Message) => void) | undefined;
		let topic: string | undefined;
		const accepted = new Set<string>();
		const acknowledged = new Map<string, () => void>();
		const networkNode = fakeNetwork(`node-14b-${role}`, false);
		const input: CreateV3RoomSessionInput<CanvasProjection> = {
			application,
			storageHost: host,
			author: identity.localAuthorId,
			...(role === "creator" ? { creatorFinalitySigner: await creator.acquireLocalAuthorFinalitySigner() } : {}),
			creatorInvite: invite,
			databaseName: role,
			issuanceDatabaseName: role,
			migrationDatabaseNamespace: role,
			initialLogicalTime: 3,
			objectId,
			publicKeyBytes: Uint8Array.from(Buffer.from(identity.localAuthorId, "hex")),
			roomHeadAuthority: floor,
			signRegisteredVertexDigest: (digest) => identity.signWithLocalAuthor(digest),
			onProjection: () => undefined,
			onAcceptedVertex: (vertex) => {
				const digest = hex(vertex.digest);
				accepted.add(digest);
				acknowledged.get(digest)?.();
			},
			openTransport: () => {
				Reflect.set(networkNode, "gossipTopicFor", (message: Message) => message.objectId);
				return {
					networkNode,
					close: () => undefined,
					openEphemeral: () => {
						throw new TypeError("NODE_14B_EPHEMERAL_UNUSED");
					},
					requestRetainedHistory: () => undefined,
					setRetainedPublisher: () => undefined,
					setIngressHandler: (selectedTopic, handler) => {
						topic = selectedTopic;
						ingress = handler;
					},
				};
			},
		};
		const room = await createV3RoomSession(input);
		rooms.add(room);
		await waitForV3RoomStartupForDiagnostics(room);
		const receive = async (
			sender: string,
			envelopes: readonly DurableIssueCommit["envelope"][],
			finalDigest: string
		) => {
			if (accepted.has(finalDigest)) return;
			let timer: ReturnType<typeof setTimeout> | undefined;
			const joined = new Promise<void>((resolve, reject) => {
				acknowledged.set(finalDigest, resolve);
				timer = setTimeout(() => reject(new TypeError("NODE_14B_ADMISSION_TIMEOUT")), 30_000);
			});
			try {
				for (const envelope of envelopes)
					required(ingress)(
						Message.create({
							objectId: required(topic),
							sender,
							type: MessageType.MESSAGE_TYPE_V3_ENVELOPE,
							data: V3Envelope.encode({
								canonicalPreimage: envelope.canonicalPreimageBytes,
								signature: envelope.signature,
							}).finish(),
						})
					);
				await joined;
			} finally {
				if (timer !== undefined) clearTimeout(timer);
				acknowledged.delete(finalDigest);
			}
		};
		return { room, floor, networkNode, receive };
	};

	const readIssued = async (host: ReturnType<typeof makeHost>, name: string, author: string) => {
		const store = await host.openIssuance(name);
		try {
			const scope = { author, objectId };
			const lineage = await store.readLineage(scope);
			const rows: DurableIssueCommit[] = [];
			for (let seq = 0; seq < lineage.next; seq++) {
				const row = await store.readIssued(scope, seq);
				if (row !== undefined) rows.push(row);
			}
			return rows;
		} finally {
			await store.close();
		}
	};

	const deliverSuccessor = async (
		creatorSession: Awaited<ReturnType<typeof openRole>>,
		writerSession: Awaited<ReturnType<typeof openRole>>
	) => {
		const parsed = parseStorageObjectId(objectId);
		if (!parsed.ok) throw new TypeError("NODE_14B_INVALID_OBJECT");
		const store = await creatorHost.openAhe("creator--ahe");
		const snapshots = await creatorHost.openSnapshots("creator");
		try {
			const exported = await readCreatorSuccessorExport({
				store,
				snapshotStore: snapshots,
				catalog: application.catalog,
				objectId: parsed.value,
				pinnedGenesisAnchorDigest: invite.pinnedGenesisAnchorDigest,
				exactCanonicalGenesisAnchorPreimageBytes: invite.exactCanonicalGenesisAnchorPreimageBytes,
				detachedGenesisSignature: invite.detachedGenesisSignature,
			});
			const scope = await snapshots.openScope(exported.declaration);
			const read = scope.verificationQuarantine.open(new AbortController().signal);
			const chunks: Uint8Array[] = [];
			try {
				for (const descriptor of exported.declaration.chunks) chunks.push(required(await read.read(descriptor)));
			} finally {
				await read.discard();
				await scope.release();
			}
			const scripted = new ScriptedSnapshotChunkPort(
				{ declaration: exported.declaration, chunks } as ConstructorParameters<typeof ScriptedSnapshotChunkPort>[0],
				new Map([["node-14b-writer", "honest"]]),
				"node-14b-creator"
			);
			Reflect.set(creatorSession.networkNode, "createSnapshotChunkProtocolHost", () => scripted);
			const offer = await creatorSession.room.exportCreatorSuccessor();
			ports.add(scripted);
			const port: SnapshotChunkProtocolPort = {
				localPeerId: "node-14b-writer",
				connectedPeers: () => ["node-14b-creator"],
				close: () => Promise.resolve(),
				serve: () => () => undefined,
				open: (peer) => {
					const frames: Uint8Array[] = [];
					let closed = false;
					return Promise.resolve({
						peerId: peer,
						abort: () => {
							closed = true;
						},
						close: () => {
							closed = true;
							return Promise.resolve();
						},
						read: (maximum, options) =>
							Promise.resolve().then(() => {
								options.signal.throwIfAborted();
								if (closed) throw new TypeError("NODE_14B_STREAM_CLOSED");
								const frame = required(frames.shift());
								if (frame.byteLength > maximum) throw new TypeError("NODE_14B_FRAME_LIMIT");
								return frame;
							}),
						write: async (bytes, options) => {
							options.signal.throwIfAborted();
							if (closed) throw new TypeError("NODE_14B_STREAM_CLOSED");
							frames.push(...(await scripted.dispatch("node-14b-writer", [bytes])));
						},
					});
				},
			};
			ports.add(port);
			Reflect.set(writerSession.networkNode, "createSnapshotChunkProtocolHost", () => port);
			await writerSession.room.installCreatorSuccessor({ offer, peers: ["node-14b-creator"] });
		} finally {
			await snapshots.close();
			await store.close();
		}
	};

	const readJournalCensus = async (host: ReturnType<typeof makeHost>, name: string) => {
		const journal = await host.openJournal(name);
		try {
			const result = await required(journal.readRetirementImage)({ objectId });
			if (!result.ok) throw new TypeError(`JOURNAL_IMAGE_${result.kind}`);
			const completed = result.value.control?.completed ?? null;
			return {
				scopeCount: result.value.image.scopeCount,
				rowCount: result.value.image.rowCount,
				throughEpoch: completed?.throughEpoch ?? null,
			};
		} finally {
			await journal.close();
		}
	};

	const creatorSession = await openRole("creator", creatorHost, creator);
	const writerSession = await openRole("writer", writerHost, writer);

	const creatorLullMs: number[] = [];
	const writerLullMs: number[] = [];

	for (let epoch = 0; epoch < epochs; epoch++) {
		activeRole = "moves";
		await creatorSession.room.issue(paint(`c-${epoch}`, [1, epoch % 250, 3]));
		await writerSession.room.issue(paint(`w-${epoch}`, [3, epoch % 250, 1]));

		const creatorRows = (await readIssued(creatorHost, "creator", creator.localAuthorId)).filter(
			(row) => (decodeCanonical(row.envelope.canonicalPreimageBytes) as Record<string, unknown>).epoch === epoch
		);
		const writerRows = (await readIssued(writerHost, "writer", writer.localAuthorId)).filter(
			(row) => (decodeCanonical(row.envelope.canonicalPreimageBytes) as Record<string, unknown>).epoch === epoch
		);

		await writerSession.receive(
			"node-14b-creator",
			creatorRows.map((row) => row.envelope),
			hex(required(creatorRows.at(-1)).envelope.digest)
		);
		await creatorSession.receive(
			"node-14b-writer",
			writerRows.map((row) => row.envelope),
			hex(required(writerRows.at(-1)).envelope.digest)
		);
		expect(writerSession.room.projection().state).toEqual(creatorSession.room.projection().state);

		activeRole = "creator";
		expect(await creatorSession.room.sealEpoch()).toMatchObject({ ok: true, epoch, successorEpoch: epoch + 1 });
		await creatorSession.room.adoptCreatorSuccessor();
		const c0 = performance.now();
		await creatorSession.room.maintainRecoveryPool();
		creatorLullMs.push(performance.now() - c0);

		activeRole = "writer";
		await deliverSuccessor(creatorSession, writerSession);
		const w0 = performance.now();
		await writerSession.room.maintainRecoveryPool();
		writerLullMs.push(performance.now() - w0);

		expect(writerSession.room.authority()).toMatchObject({ epoch: epoch + 1, objectId });
		expect(writerSession.room.projection().state).toEqual(creatorSession.room.projection().state);
	}

	const finalState = creatorSession.room.projection().state;
	const creatorCensus = await readJournalCensus(creatorHost, "creator");
	const writerCensus = await readJournalCensus(writerHost, "writer");

	// Cold close + reopen verification (G5)
	await creatorSession.room.close();
	rooms.delete(creatorSession.room);
	await creatorSession.floor.close();
	heads.delete(creatorSession.floor);
	await writerSession.room.close();
	rooms.delete(writerSession.room);
	await writerSession.floor.close();
	heads.delete(writerSession.floor);

	const creatorSqliteFiles = readdirSync(creatorDir).filter((f) => f.endsWith(".sqlite"));
	const writerSqliteFiles = readdirSync(writerDir).filter((f) => f.endsWith(".sqlite"));

	const reopenedCreator = await openRole("creator", makeHost(creatorDir, "reopen"), creator, "reopen");
	const reopenedWriter = await openRole("writer", makeHost(writerDir, "reopen"), writer, "reopen");
	expect(reopenedCreator.room.authority()).toMatchObject({ epoch: epochs, objectId });
	expect(reopenedWriter.room.authority()).toMatchObject({ epoch: epochs, objectId });
	expect(reopenedCreator.room.projection().state).toEqual(finalState);
	expect(reopenedWriter.room.projection().state).toEqual(finalState);

	await reopenedCreator.room.close();
	rooms.delete(reopenedCreator.room);
	await reopenedCreator.floor.close();
	heads.delete(reopenedCreator.floor);
	await reopenedWriter.room.close();
	rooms.delete(reopenedWriter.room);
	await reopenedWriter.floor.close();
	heads.delete(reopenedWriter.floor);

	return {
		creatorDir,
		writerDir,
		creatorSqliteFiles,
		writerSqliteFiles,
		finalState,
		creatorCensus,
		writerCensus,
		creatorLullMs,
		writerLullMs,
		events,
		makeHost,
		openRole,
		creator,
	};
}

it("Node single-DB watermark retirement: Creator & Writer complete mature epochs via Step-1 ledger in 1 atomic SQLite txn and match legacy 6-file semantics across 8 rollovers", async () => {
	const EPOCHS = 8;
	const singleDb = await runMultiEpochRoom("room-database", EPOCHS);
	const legacy = await runMultiEpochRoom("legacy-six-store", EPOCHS);

	// 1. Single SQLite room database file per role (NOT 5 separate store files!)
	expect(singleDb.creatorSqliteFiles).toHaveLength(1);
	expect(singleDb.writerSqliteFiles).toHaveLength(1);
	expect(legacy.creatorSqliteFiles.length).toBeGreaterThanOrEqual(5);

	// 2. Both Creator AND Writer complete mature epoch retirement via Step-1 verified-fact room-retention ledger
	//    in 1 atomic SQLite transaction (0 fallback to 4-pass legacy reconciliation on mature epochs!).
	const passEvents = singleDb.events.filter(({ event }) => event.kind === "room-retention-pass");
	const creatorLedgerApplied = passEvents.filter(
		({ role, event }) => role === "creator" && event.outcome === "applied" && event.acquisition === "ledger"
	);
	const writerLedgerApplied = passEvents.filter(
		({ role, event }) => role === "writer" && event.outcome === "applied" && event.acquisition === "ledger"
	);
	const retainedFallbacks = passEvents.filter(({ event }) => event.outcome === "retained");

	expect(creatorLedgerApplied.length, "creator Step-1 ledger passes").toBeGreaterThanOrEqual(3);
	expect(writerLedgerApplied.length, "writer Step-1 ledger passes").toBeGreaterThanOrEqual(3);
	expect(retainedFallbacks, "zero fallback to legacy 4-pass reconciliation").toEqual([]);

	for (const { event } of [...creatorLedgerApplied, ...writerLedgerApplied]) {
		const decisions = event.decisions as ReadonlyArray<unknown>;
		expect(decisions, "1 atomic SQLite decision transaction per mature epoch").toHaveLength(1);
	}

	// 3. Exact semantic state & bounded-window census equivalence vs legacy 6-file Node host.
	expect(singleDb.finalState).toEqual(legacy.finalState);
	expect(singleDb.creatorCensus).toEqual(legacy.creatorCensus);
	expect(singleDb.writerCensus).toEqual(legacy.writerCensus);

	// 4. Tampered durable control/watermark bytes fail closed on cold reopen (G5/G8).
	const creatorRoomFile = join(singleDb.creatorDir, required(singleDb.creatorSqliteFiles[0]));
	const raw = new DatabaseSync(creatorRoomFile);
	try {
		raw.exec("UPDATE ahe_retirement_controls SET record = X'00010203'");
	} finally {
		raw.close();
	}
	await expect(
		singleDb.openRole("creator", singleDb.makeHost(singleDb.creatorDir, "reopen"), singleDb.creator, "reopen")
	).rejects.toThrow();
}, 600_000);
