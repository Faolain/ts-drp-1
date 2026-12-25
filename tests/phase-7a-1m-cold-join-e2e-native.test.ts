/* eslint-disable @typescript-eslint/explicit-function-return-type -- Native E2E test harness. */
import "fake-indexeddb/auto";
import { decodeCanonical, encodeCanonical, hashDomain } from "@ts-drp/canonical";
import {
	type ArchiveLimits,
	buildArchiveSegmentV2,
	type ClosedArchiveSourceRecord,
	CompactMerkleAccumulator,
	createVerifiedArchiveContentPager,
	deriveClosedEpochArchiveAppend,
	EMPTY_MERKLE_ROOT,
	type EpochVertex,
	inspectArchiveSegmentChunkPlan,
	produceClosedEpochArchive,
	type UntrustedArchivePageFetchResult,
	type UntrustedArchivePageSource,
	verifyArchiveIndexEntry,
	verifyArchiveSegmentSignaturesBatch,
} from "@ts-drp/compaction";
import type { SnapshotChunkProtocolPort, SnapshotChunkProtocolStream } from "@ts-drp/network/snapshot-transfer";
import {
	digestReceivedVertexPreimage,
	vertexCanonicalBytes,
} from "@ts-drp/protocol-v3/internal/received-vertex-authentication";
import {
	type ArchiveAppendDeclaration,
	type ArchiveArtifactRef,
	type ArchiveStorage,
	type ArchiveStorageCapacity,
	digestBlob,
	parseStorageObjectId,
} from "@ts-drp/storage";
import { Message } from "@ts-drp/types";
import { generateKeyPairSync, sign, verify } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import { fakeNetwork } from "./fixtures/phase-4b-v3/live-snapshot.js";
import { ScriptedSnapshotChunkPort } from "./fixtures/phase-4c-v3/snapshot-pull-transport.js";
import { chatArchiveMessageKey, createChatArchiveHistoryClient } from "../examples/chat/src/archive-history.js";
import { openShippingChatCatalogs } from "../examples/chat/src/chat-catalogs.js";
import { CHAT_GENESIS_PROFILE } from "../examples/chat/src/profile.js";
import {
	createShippingChatSharesGenesisStateBytes,
	createShippingV3ChatApplication,
	type ShippingChatMessage,
	type ShippingChatProjection,
} from "../examples/chat/src/v3-chat-application.js";
import {
	createV3RoomCreatorInviteMaterial,
	createV3RoomSession,
	type V3RoomSession,
	waitForV3RoomStartupForDiagnostics,
} from "../examples/v3-room/src/index.js";
import { Keychain } from "../packages/keychain/src/keychain.js";
import {
	createCreatorSuccessorMaterialServer,
	readCreatorSuccessorExport,
} from "../packages/node/src/creator-adoption.js";
import { NodeEphemeralAdapter } from "../packages/node/src/ephemeral.js";
import {
	ARCHIVE_WIRE_RESPONSE_PREFIX,
	type ArchiveSegmentTransport,
	createArchiveStorageSegmentProvider,
	createCompositeArchiveSegmentTransport,
	createHttpArchiveMirrorTransport,
	encodeArchiveWireResponse,
} from "../packages/node/src/internal/archive-live-bridge.js";
import { NodeRoomNetworkAdapter } from "../packages/node/src/room-network.js";
import { createBrowserArchiveStorage } from "../packages/storage-browser/src/archive.js";
import { createNodeArchiveStorage } from "../packages/storage-node/src/archive.js";
import { createNodeRoomHeadAuthority } from "../packages/storage-node/src/room-head.js";
import { createNodeV3RoomStorageHost } from "../packages/storage-node/src/v3-room-host.js";

const hex = (bytes: Uint8Array): string => Buffer.from(bytes).toString("hex");
const EMPTY_ROOT_HEX = hex(EMPTY_MERKLE_ROOT);

const directories = new Set<string>();
const openRooms = new Set<V3RoomSession<ShippingChatProjection>>();
const openHeads = new Set<ReturnType<typeof createNodeRoomHeadAuthority>>();
const openKeychains = new Set<Keychain>();
const openPorts = new Set<SnapshotChunkProtocolPort>();
const openArchives = new Set<ArchiveStorage>();
const openAdapters = new Set<NodeRoomNetworkAdapter>();

function required<T>(value: T | undefined, label = "expected value"): T {
	if (value === undefined) throw new TypeError(`missing ${label}`);
	return value;
}

function blobDigestHex(bytes: Uint8Array): string {
	const res = digestBlob(bytes);
	if (!res.ok) throw new TypeError("invalid archive blob");
	return res.value;
}

function chunkDigestHex(objectId: string, startOrdinal: number, chunkIndex: number, bytes: Uint8Array): string {
	return hex(
		hashDomain(
			"ts-drp/archive-chunk/v3",
			encodeCanonical(objectId),
			encodeCanonical(startOrdinal),
			encodeCanonical(chunkIndex),
			bytes
		)
	);
}

afterEach(async () => {
	for (const room of openRooms) await room.close().catch(() => undefined);
	openRooms.clear();
	for (const adapter of openAdapters) await adapter.closeAll().catch(() => undefined);
	openAdapters.clear();
	for (const port of openPorts) await port.close().catch(() => undefined);
	openPorts.clear();
	for (const head of openHeads) await head.close().catch(() => undefined);
	openHeads.clear();
	for (const archive of openArchives) await archive.close().catch(() => undefined);
	openArchives.clear();
	for (const keychain of openKeychains) await keychain.stop().catch(() => undefined);
	openKeychains.clear();
	for (const directory of directories) rmSync(directory, { recursive: true, force: true });
	directories.clear();
});

// Wires two in-process fakeNetwork nodes + NodeRoomNetworkAdapters so direct
// sendMessage(peerId, message) delivers cleanly into the recipient's adapter.route(message).
function createLinkedRoomNetworkPair(peerA: string, peerB: string) {
	const netA = fakeNetwork(peerA, false);
	const netB = fakeNetwork(peerB, false);
	const adapterA = new NodeRoomNetworkAdapter(netA, new NodeEphemeralAdapter(netA, () => undefined, null));
	const adapterB = new NodeRoomNetworkAdapter(netB, new NodeEphemeralAdapter(netB, () => undefined, null));
	openAdapters.add(adapterA);
	openAdapters.add(adapterB);

	const wireDirect = (
		srcNet: ReturnType<typeof fakeNetwork>,
		peerId: string,
		targetPeerId: string,
		targetAdapter: NodeRoomNetworkAdapter
	) => {
		Reflect.set(srcNet, "getAllPeers", () => [targetPeerId]);
		Reflect.set(srcNet, "getGroupPeers", () => [targetPeerId]);
		Reflect.set(srcNet, "gossipTopicFor", () => undefined);
		Reflect.set(srcNet, "claimIngressEvidence", undefined);
		Reflect.set(srcNet, "sendMessage", (toPeer: string, msg: Message) => {
			if (toPeer !== targetPeerId) return Promise.reject(new Error(`unknown peer ${toPeer}`));
			const delivered = Message.create({
				data: msg.data.slice(),
				objectId: msg.objectId,
				sender: peerId,
				type: msg.type,
			});
			queueMicrotask(() => {
				targetAdapter.route(delivered);
			});
			return Promise.resolve();
		});
	};
	wireDirect(netA, peerA, peerB, adapterB);
	wireDirect(netB, peerB, peerA, adapterA);

	return { netA, netB, adapterA, adapterB };
}

// Builds a canonical archive segment matching produceClosedEpochArchive / readArchiveSegment
// byte-for-byte, streaming records directly into canonical segment/chunk/index artifacts.
function buildCanonicalChatSegment(input: {
	objectId: string;
	epoch: number;
	anchor: string;
	author: string;
	startOrdinal: number;
	recordCount: number;
	startAuthorSequence: number;
	initialDependency: string;
	chunkBytes: number;
	signRecord?(digest: Uint8Array, ordinal: number): Uint8Array;
	fallbackSignature: Uint8Array;
}): {
	readonly segmentDigest: string;
	readonly descriptorBytes: Uint8Array;
	readonly indexEntryBytes: Uint8Array;
	readonly artifacts: readonly { ref: ArchiveArtifactRef; bytes: Uint8Array }[];
	readonly indexEntryRef: ArchiveArtifactRef;
	readonly lastVertexDigest: string;
	readonly startOrdinal: number;
	readonly endOrdinal: number;
} {
	const records: Array<{
		ordinal: number;
		vertexDigest: string;
		exactCanonicalPreimageBytes: Uint8Array;
		detachedSignature: Uint8Array;
	}> = [];
	let dependency = input.initialDependency;
	for (let i = 0; i < input.recordCount; i++) {
		const ordinal = input.startOrdinal + i;
		const authorSequence = input.startAuthorSequence + i;
		const operation = {
			action: "message",
			clientOperationId: `m${ordinal}`,
			displayTimeMs: 1_791_662_400_000 + ordinal,
			text: `archived chat message #${ordinal} (epoch ${input.epoch})`,
		};
		const exactCanonicalPreimageBytes = vertexCanonicalBytes({
			kind: "drp-vertex",
			protocolMajor: 3,
			objectId: input.objectId,
			epoch: input.epoch,
			anchor: input.anchor,
			author: input.author,
			authorSequence,
			logicalTime: authorSequence + 1,
			dependencies: [dependency],
			operation,
		});
		const preimageDigest = digestReceivedVertexPreimage(exactCanonicalPreimageBytes);
		const vertexDigest = hex(preimageDigest);
		const detachedSignature =
			input.signRecord !== undefined ? input.signRecord(preimageDigest, ordinal) : input.fallbackSignature;
		records.push({ ordinal, vertexDigest, exactCanonicalPreimageBytes, detachedSignature });
		dependency = vertexDigest;
	}

	const payload = encodeCanonical(
		{
			kind: "drp-archive-segment-payload",
			protocolMajor: 3,
			schemaVersion: 1,
			objectId: input.objectId,
			epoch: input.epoch,
			startOrdinal: input.startOrdinal,
			records,
		},
		{ maxBytes: 2 * 1024 * 1024, maxDepth: 128, maxItems: 1_000_000 }
	);
	const payloadDigest = hex(hashDomain("ts-drp/archive-payload/v3", payload));
	const chunks: Array<{ index: number; digest: string; bytes: Uint8Array }> = [];
	for (let offset = 0; offset < payload.byteLength; offset += input.chunkBytes) {
		const slice = payload.slice(offset, Math.min(payload.byteLength, offset + input.chunkBytes));
		const index = chunks.length;
		chunks.push({
			index,
			digest: chunkDigestHex(input.objectId, input.startOrdinal, index, slice),
			bytes: slice,
		});
	}
	const endOrdinal = input.startOrdinal + input.recordCount - 1;
	const descriptor = {
		kind: "drp-archive-segment",
		protocolMajor: 3,
		encodingVersion: "drp-canonical-profile-1",
		schemaVersion: 1,
		objectId: input.objectId,
		epoch: input.epoch,
		startOrdinal: input.startOrdinal,
		endOrdinal,
		recordCount: input.recordCount,
		payloadDigest,
		totalBytes: payload.byteLength,
		chunks: chunks.map((chunk) => ({ index: chunk.index, digest: chunk.digest, byteLength: chunk.bytes.byteLength })),
	};
	const descriptorBytes = encodeCanonical(descriptor, { maxBytes: 2 * 1024 * 1024, maxDepth: 8, maxItems: 1_000_000 });
	const segmentDigest = hex(hashDomain("ts-drp/archive-segment/v3", descriptorBytes));
	const indexEntryBytes = encodeCanonical(
		{
			objectId: input.objectId,
			startOrdinal: input.startOrdinal,
			endOrdinal,
			recordCount: input.recordCount,
			segmentDigest,
			payloadDigest,
		},
		{ maxBytes: 4096, maxDepth: 4, maxItems: 32 }
	);
	const segmentRef: ArchiveArtifactRef = {
		kind: "segment",
		digest: segmentDigest,
		byteLength: descriptorBytes.byteLength,
	};
	const indexEntryRef: ArchiveArtifactRef = {
		kind: "index-entry",
		digest: blobDigestHex(indexEntryBytes),
		byteLength: indexEntryBytes.byteLength,
	};
	const artifacts: Array<{ ref: ArchiveArtifactRef; bytes: Uint8Array }> = [
		{ ref: segmentRef, bytes: descriptorBytes },
		{ ref: indexEntryRef, bytes: indexEntryBytes },
		...chunks.map((chunk) => ({
			ref: {
				kind: "chunk" as const,
				digest: chunk.digest,
				byteLength: chunk.bytes.byteLength,
				startOrdinal: input.startOrdinal,
				chunkIndex: chunk.index,
			},
			bytes: chunk.bytes,
		})),
	];
	return {
		segmentDigest,
		descriptorBytes,
		indexEntryBytes,
		artifacts,
		indexEntryRef,
		lastVertexDigest: dependency,
		startOrdinal: input.startOrdinal,
		endOrdinal,
	};
}

// Commits one epoch's archive artifacts into ArchiveStorage (Node SQLite or Browser IDB).
async function commitArchiveEpoch(input: {
	store: ArchiveStorage;
	objectId: string;
	pinnedGenesisAnchorDigest: string;
	sourceEpoch: number;
	sourceAnchorDigest: string;
	sourceCloseSetRoot: string;
	accumulator: CompactMerkleAccumulator;
	segments: readonly {
		readonly indexEntryBytes: Uint8Array;
		readonly indexEntryRef: ArchiveArtifactRef;
		readonly artifacts: readonly { ref: ArchiveArtifactRef; bytes: Uint8Array }[];
	}[];
}): Promise<string> {
	const status = await input.store.inspect();
	for (const seg of input.segments) {
		input.accumulator.append(seg.indexEntryBytes);
	}
	const targetRoot = hex(input.accumulator.root());
	const allArtifacts = input.segments.flatMap((seg) => seg.artifacts);
	const declaration: ArchiveAppendDeclaration = {
		objectId: input.objectId,
		pinnedGenesisAnchorDigest: input.pinnedGenesisAnchorDigest,
		sourceEpoch: input.sourceEpoch,
		sourceAnchorDigest: input.sourceAnchorDigest,
		sourceCloseSetRoot: input.sourceCloseSetRoot,
		expected: status.position,
		targetRoot,
		artifacts: allArtifacts.map((a) => a.ref),
		indexEntries: input.segments.map((seg) => seg.indexEntryRef),
	};
	const began = await input.store.beginAppend(declaration);
	for (const artifact of allArtifacts) {
		await input.store.writeArtifact({
			intentDigest: began.intentDigest,
			ref: artifact.ref,
			bytes: artifact.bytes,
		});
	}
	await input.store.prepareAppend(began.intentDigest);
	const committed = await input.store.commitPreparedAppend({
		intentDigest: began.intentDigest,
		expected: status.position,
	});
	expect(committed.root).toBe(targetRoot);
	return targetRoot;
}

describe("Phase 7a Live Archive Production, Peer/Mirror Fetch & 1M-Message Cold-Join E2E Gate", () => {
	it("answers for a room member that keeps no archive, instead of leaving the reader to its deadline", async () => {
		const linked = createLinkedRoomNetworkPair("reader", "member");
		const [reader] = [linked.adapterA, linked.adapterB].map((adapter) =>
			adapter.open(
				"creator:room-without-archive",
				"creator",
				() => Promise.resolve(),
				() => undefined
			)
		);
		const segment = await reader?.requestArchiveSegment?.("member", {
			archiveRootDigest: EMPTY_ROOT_HEX,
			archiveIndexSize: 1,
			leafIndex: 0,
		});
		// The member's own answer: a reader that gave up at its deadline gives a reason.
		expect(segment).toEqual({ status: "unavailable" });
	});

	it("produces live multi-epoch v3-room archives, serves cold-joining peers over room-network + mirror failover, and overlays hot edits/tombstones", async () => {
		const directory = mkdtempSync(join(tmpdir(), "phase7a-live-v3-room-"));
		directories.add(directory);

		const catalogEntry = openShippingChatCatalogs().shared;
		const creatorKeychain = new Keychain({ private_key_seed: "phase7a-live-creator-v1" });
		const coldPeerKeychain = new Keychain({ private_key_seed: "phase7a-live-cold-peer-v1" });
		await creatorKeychain.start();
		await coldPeerKeychain.start();
		openKeychains.add(creatorKeychain);
		openKeychains.add(coldPeerKeychain);

		const creatorPeerId = "phase7a-creator-peer";
		const coldPeerId = "phase7a-cold-peer";
		const objectId = `${creatorPeerId}:${hex(hashDomain("phase7a-live-archive-room/v1", new TextEncoder().encode(directory))).slice(0, 32)}`;
		const exactCanonicalLatchedAclBytes = encodeCanonical({
			epoch: 0,
			kind: "drp-v3-latched-acl",
			members: [
				{
					author: creatorKeychain.localAuthorId,
					finalityKey: creatorKeychain.localAuthorId,
					groups: ["admin", "finality", "writer"],
				},
			],
			objectId,
			permissionless: false,
			version: CHAT_GENESIS_PROFILE.latchedAclVersion,
		});
		const application = await createShippingV3ChatApplication({
			catalog: catalogEntry.catalog,
			blueprintDigest: catalogEntry.blueprintDigest,
			exactCanonicalGenesisLatchedAclBytes: exactCanonicalLatchedAclBytes,
		});
		const signers = [{ publicKey: creatorKeychain.localAuthorId, signerId: "creator" }];
		const invite = await createV3RoomCreatorInviteMaterial({
			blueprintDigest: catalogEntry.blueprintDigest,
			exactCanonicalApplicationStateBytes: createShippingChatSharesGenesisStateBytes({
				exactCanonicalLatchedAclBytes,
				version: 6,
			}),
			exactCanonicalLatchedAclBytes,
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
				profileId: CHAT_GENESIS_PROFILE.profileId,
				quorum: 1,
				signers,
			}),
			exactCanonicalSignerSetBytes: encodeCanonical(signers),
			objectId,
			signGenesisAnchorDigest: (digest) => creatorKeychain.signWithLocalAuthor(digest),
		});

		const linked = createLinkedRoomNetworkPair(creatorPeerId, coldPeerId);
		const archiveCapacity: ArchiveStorageCapacity = Object.freeze({
			maxArtifactBytes: 16_384,
			maxTotalEncodedBytes: 262_144,
			maxArtifacts: 128,
			maxAppendArtifacts: 32,
			maxAppendEncodedBytes: 65_536,
			maxControlBytes: 16_384,
			maxReadPageEntries: 8,
			maxReadPageBytes: 32_768,
			maxReadHandles: 4,
			maxQueuedCalls: 16,
		});
		const liveLimits: ArchiveLimits = Object.freeze({
			maxSegmentBytes: 16_384,
			maxRecordsPerSegment: 2,
			chunkBytes: 4096,
			maxChunks: 8,
			maxSegments: 8,
		});
		const creatorHead = createNodeRoomHeadAuthority({
			filename: join(directory, "creator-floor.sqlite"),
			initialization: { kind: "create" },
		});
		openHeads.add(creatorHead);

		let creatorArchiveStoreRef: ArchiveStorage | undefined;
		const creator = await createV3RoomSession<ShippingChatProjection>({
			application,
			storageHost: createNodeV3RoomStorageHost({ directory, initialization: () => "create" }),
			author: creatorKeychain.localAuthorId,
			creatorInvite: invite,
			creatorFinalitySigner: await creatorKeychain.acquireLocalAuthorFinalitySigner(),
			openCreatorArchive: (scope) => {
				const store = createNodeArchiveStorage({
					filename: join(directory, "creator-live-archive.sqlite"),
					initialization: "create",
					objectId: scope.objectId,
					pinnedGenesisAnchorDigest: scope.pinnedGenesisAnchorDigest,
					capacity: archiveCapacity,
				});
				creatorArchiveStoreRef = store;
				return Promise.resolve({ store, limits: liveLimits });
			},
			createOperationAdmissionPolicy: application.createOperationAdmissionPolicy,
			databaseName: "live-creator",
			issuanceDatabaseName: "live-creator",
			migrationDatabaseNamespace: "live-creator",
			initialLogicalTime: 3,
			objectId,
			publicKeyBytes: Uint8Array.from(Buffer.from(creatorKeychain.localAuthorId, "hex")),
			roomHeadAuthority: creatorHead,
			signRegisteredVertexDigest: (digest) => creatorKeychain.signWithLocalAuthor(digest),
			onAcceptedVertex: () => undefined,
			onProjection: () => undefined,
			openTransport: (id) =>
				linked.adapterA.open(
					id,
					creatorPeerId,
					() => Promise.resolve(),
					() => undefined
				),
		});
		openRooms.add(creator);
		await waitForV3RoomStartupForDiagnostics(creator);
		expect(creator.archiveRootDigest?.()).toBe(EMPTY_ROOT_HEX);

		// Epoch 0 messages -> seal & adopt epoch 1
		await creator.issue({
			action: "message",
			clientOperationId: "e0-m0",
			displayTimeMs: 1_791_662_400_000,
			text: "epoch 0 alpha",
		});
		await creator.issue({
			action: "message",
			clientOperationId: "e0-m1",
			displayTimeMs: 1_791_662_400_001,
			text: "epoch 0 beta",
		});
		await creator.issue({
			action: "message",
			clientOperationId: "e0-m2",
			displayTimeMs: 1_791_662_400_002,
			text: "epoch 0 gamma",
		});
		const sealed0 = await creator.sealEpoch();
		expect(sealed0).toMatchObject({ ok: true, successorEpoch: 1 });
		await creator.adoptCreatorSuccessor();
		const rootAfterEpoch0 = required(creator.archiveRootDigest?.(), "epoch 1 archiveRootDigest");
		expect(rootAfterEpoch0).not.toBe(EMPTY_ROOT_HEX);

		// Epoch 1 messages -> seal & adopt epoch 2
		await creator.issue({
			action: "message",
			clientOperationId: "e1-m0",
			displayTimeMs: 1_791_662_401_000,
			text: "epoch 1 delta",
		});
		await creator.issue({
			action: "message",
			clientOperationId: "e1-m1",
			displayTimeMs: 1_791_662_401_001,
			text: "epoch 1 epsilon",
		});
		const sealed1 = await creator.sealEpoch();
		expect(sealed1).toMatchObject({ ok: true, successorEpoch: 2 });
		await creator.adoptCreatorSuccessor();
		const rootAfterEpoch1 = required(creator.archiveRootDigest?.(), "epoch 2 archiveRootDigest");
		expect(rootAfterEpoch1).not.toBe(rootAfterEpoch0);

		// Live active epoch 2 message (stays in hot window)
		await creator.issue({
			action: "message",
			clientOperationId: "e2-live",
			displayTimeMs: 1_791_662_402_000,
			text: "live epoch 2 message",
		});

		// Prepare creator successor delivery port so cold peer joins cleanly at epoch 2
		const host = createNodeV3RoomStorageHost({ directory, initialization: () => "reopen" });
		const aheStore = await host.openAhe("live-creator--ahe");
		const snapshotStore = await host.openSnapshots("live-creator");
		const parsedObject = parseStorageObjectId(objectId);
		if (!parsedObject.ok) throw new TypeError("invalid objectId");
		const exported = await readCreatorSuccessorExport({
			store: aheStore,
			snapshotStore,
			catalog: application.catalog,
			objectId: parsedObject.value,
			pinnedGenesisAnchorDigest: invite.pinnedGenesisAnchorDigest,
			exactCanonicalGenesisAnchorPreimageBytes: invite.exactCanonicalGenesisAnchorPreimageBytes,
			detachedGenesisSignature: invite.detachedGenesisSignature,
		});
		const scope = await snapshotStore.openScope(exported.declaration);
		const read = scope.verificationQuarantine.open(new AbortController().signal);
		const snapshotChunks: Uint8Array[] = [];
		try {
			for (const descriptor of exported.declaration.chunks) {
				const chunk = await read.read(descriptor);
				if (chunk === undefined) throw new TypeError("PHASE7A_SNAPSHOT_CHUNK_MISSING");
				snapshotChunks.push(chunk);
			}
		} finally {
			await read.discard();
			await scope.release();
		}
		const scripted = new ScriptedSnapshotChunkPort(
			{ declaration: exported.declaration, chunks: snapshotChunks } as ConstructorParameters<
				typeof ScriptedSnapshotChunkPort
			>[0],
			new Map([[creatorPeerId, "honest"]]),
			coldPeerId
		);
		const materialServer = createCreatorSuccessorMaterialServer({
			identity: {
				author: creatorKeychain.localAuthorId,
				sign: (digest) => creatorKeychain.signWithLocalAuthor(digest),
				isAuthorizedAuthor: () => true,
			},
			localPeerId: creatorPeerId,
			manifestDigest: exported.declaration.scope.manifestDigest,
			material: exported.material,
			connectedPeers: () => [coldPeerId],
		});
		const deliveryPort: SnapshotChunkProtocolPort = {
			localPeerId: coldPeerId,
			connectedPeers: () => [creatorPeerId],
			close: () => scripted.close(),
			serve: (handler) => scripted.serve(handler),
			open: async (peer) => {
				const stream = await scripted.open(peer);
				const frames: Uint8Array[] = [];
				let isMaterial = false;
				return {
					peerId: peer,
					abort: (reason) => stream.abort(reason),
					close: () => stream.close(),
					read: async (maximum, options) => {
						if (!isMaterial) return stream.read(maximum, options);
						options.signal.throwIfAborted();
						const frame = frames.shift();
						if (frame === undefined || frame.byteLength > maximum) throw new TypeError("MATERIAL_FRAME_INVALID");
						return frame;
					},
					write: async (bytes, options) => {
						const request = decodeCanonical(bytes) as Record<string, unknown>;
						if (request.kind !== "creator-successor-material-request") return stream.write(bytes, options);
						isMaterial = true;
						const inbound: SnapshotChunkProtocolStream = {
							peerId: coldPeerId,
							abort: () => undefined,
							close: () => Promise.resolve(),
							read: () => Promise.reject(new TypeError("MATERIAL_REREAD")),
							write: (frame) => {
								frames.push(new Uint8Array(frame));
								return Promise.resolve();
							},
						};
						if (!(await materialServer.control(inbound, bytes))) throw new TypeError("MATERIAL_REFUSED");
					},
				};
			},
		};
		openPorts.add(deliveryPort);
		Reflect.set(linked.netB, "createSnapshotChunkProtocolHost", () => deliveryPort);

		// Brand-new cold peer joins at epoch 2 with 0 archive bytes!
		const coldHead = createNodeRoomHeadAuthority({
			filename: join(directory, "cold-peer-floor.sqlite"),
			initialization: { kind: "create" },
		});
		openHeads.add(coldHead);
		const coldPeer = await createV3RoomSession<ShippingChatProjection>({
			receiveOnly: true,
			application,
			storageHost: createNodeV3RoomStorageHost({ directory, initialization: () => "create" }),
			author: coldPeerKeychain.localAuthorId,
			creatorInvite: invite,
			createOperationAdmissionPolicy: application.createOperationAdmissionPolicy,
			databaseName: "cold-peer",
			issuanceDatabaseName: "cold-peer",
			migrationDatabaseNamespace: "cold-peer",
			initialLogicalTime: 3,
			objectId,
			publicKeyBytes: Uint8Array.from(Buffer.from(coldPeerKeychain.localAuthorId, "hex")),
			roomHeadAuthority: coldHead,
			signRegisteredVertexDigest: (digest) => coldPeerKeychain.signWithLocalAuthor(digest),
			onAcceptedVertex: () => undefined,
			onProjection: () => undefined,
			openTransport: (id) =>
				linked.adapterB.open(
					id,
					creatorPeerId,
					() => Promise.resolve(),
					() => undefined
				),
		});
		openRooms.add(coldPeer);
		await waitForV3RoomStartupForDiagnostics(coldPeer);
		await coldPeer.installCreatorSuccessor({ offer: exported.offer, peers: [creatorPeerId] });
		await snapshotStore.close();
		await aheStore.close();

		// Cold peer immediately has the certified archiveRootDigest from epoch 2 anchor with 0 archive bytes fetched!
		expect(coldPeer.authority()?.epoch).toBe(2);
		expect(coldPeer.archiveRootDigest?.()).toBe(rootAfterEpoch1);

		const peerTransport = required(
			coldPeer.createArchiveSegmentTransport?.({ peerIds: [creatorPeerId] }),
			"peer archive transport"
		);
		const chatHistory = createChatArchiveHistoryClient({
			objectId,
			transport: peerTransport,
			limits: liveLimits,
			maxCachePages: 4,
		});

		// Bootstrap manifest ONLY -> 0 archive segment bytes transferred!
		const boot = await chatHistory.bootstrapFromSession(coldPeer, { peerIds: [creatorPeerId] });
		expect(boot.ok).toBe(true);
		expect(chatHistory.inspect().transferredBytes).toBe(0);
		expect(chatHistory.inspect().downloadedPages).toBe(0);
		expect(chatHistory.inspect().pin?.archiveIndexRoot).toBe(rootAfterEpoch1);

		// Apply hot edit to e0-m1 and hot tombstone to e0-m0 (plus attempt a resurrection edit on e0-m0)
		const keyM0 = chatArchiveMessageKey(creatorKeychain.localAuthorId, "e0-m0");
		const keyM1 = chatArchiveMessageKey(creatorKeychain.localAuthorId, "e0-m1");
		chatHistory.applyTombstone({ key: keyM0, version: 1 });
		chatHistory.applyEdit({
			key: keyM0,
			author: creatorKeychain.localAuthorId,
			clientOperationId: "e0-m0",
			text: "RESURRECTION MUST BE IGNORED",
			displayTimeMs: 1_791_662_400_000,
			epoch: 0,
			ordinal: 0,
			vertexDigest: "0".repeat(64),
			version: 99,
		});
		chatHistory.applyEdit({
			key: keyM1,
			author: creatorKeychain.localAuthorId,
			clientOperationId: "e0-m1",
			text: "epoch 0 beta [EDITED IN HOT WINDOW]",
			displayTimeMs: 1_791_662_400_001,
			epoch: 0,
			ordinal: 1,
			vertexDigest: "1".repeat(64),
			version: 2,
		});

		// Page backwards through ALL archived segments over live room-network P2P wire frames!
		const pagedIds: string[] = [];
		let editedSeen = false;
		for (;;) {
			const page = await chatHistory.loadOlderPage();
			if (!page.ok) {
				expect(page.code).toBe("ARCHIVE_NO_OLDER_PAGES");
				break;
			}
			for (const msg of page.messages) {
				pagedIds.push(msg.clientOperationId);
				if (msg.clientOperationId === "e0-m1") {
					expect(msg.text).toBe("epoch 0 beta [EDITED IN HOT WINDOW]");
					expect(msg.edited).toBe(true);
					editedSeen = true;
				}
			}
		}
		expect(editedSeen).toBe(true);
		// Tombstoned e0-m0 must NEVER appear!
		expect(pagedIds).not.toContain("e0-m0");
		expect(pagedIds).toContain("e0-m1");
		expect(pagedIds).toContain("e0-m2");
		expect(pagedIds).toContain("e1-m0");
		expect(pagedIds).toContain("e1-m1");

		// Asked for a root the creator has already moved on from, it says so. The relay both are connected to is not asked:
		// it knows no room, and waiting for its answer used up the time in which the reader would have asked again.
		const relay = "phase7a-relay";
		let relayAsked = false;
		const sendToRoomPeer = linked.netB.sendMessage.bind(linked.netB);
		Reflect.set(linked.netB, "getAllPeers", () => [creatorPeerId, relay]);
		Reflect.set(linked.netB, "sendMessage", (peerId: string, message: Message) => {
			if (peerId !== relay) return sendToRoomPeer(peerId, message);
			relayAsked = true;
			return Promise.resolve();
		});
		const moved = await required(coldPeer.createArchiveSegmentTransport?.(), "room archive transport").getSegment({
			objectId,
			archiveRootDigest: rootAfterEpoch0,
			archiveIndexSize: 1,
			leafIndex: 0,
		});
		expect({ moved, relayAsked }).toEqual({
			moved: {
				status: "unavailable",
				reason: "local archive store position does not match pinned archiveRootDigest",
			},
			relayAsked: false,
		});
		Reflect.set(linked.netB, "sendMessage", sendToRoomPeer);

		// Merge with live epoch 2 window
		const liveMessages: ShippingChatMessage[] = [
			{
				author: creatorKeychain.localAuthorId,
				clientOperationId: "e2-live",
				displayTimeMs: 1_791_662_402_000,
				text: "live epoch 2 message",
			},
		];
		const merged = chatHistory.mergeWithLiveWindow(liveMessages);
		expect(merged.some((m) => m.clientOperationId === "e2-live" && m.inWindow)).toBe(true);
		expect(merged.some((m) => m.clientOperationId === "e0-m1" && m.text.includes("[EDITED IN HOT WINDOW]"))).toBe(true);
		expect(merged.some((m) => m.clientOperationId === "e0-m0")).toBe(false);

		// Verify composite malicious-peer -> HTTP mirror failover!
		const localArchiveStore = required(creatorArchiveStoreRef, "creatorArchiveStore");
		const honestProvider = createArchiveStorageSegmentProvider({
			store: localArchiveStore,
			objectId,
			readEpoch: () => 2,
		});
		const mirrorTransport = createHttpArchiveMirrorTransport({
			baseUrl: "https://archive-mirror.example.invalid",
			fetch: async (url) => {
				const parsed = new URL(String(url));
				if (parsed.pathname.endsWith("/manifest")) {
					const manifest = await honestProvider.getManifest({ objectId });
					const wire = encodeArchiveWireResponse({ kind: "manifest", requestId: "0123456789abcdef", manifest });
					return new Response(wire.subarray(ARCHIVE_WIRE_RESPONSE_PREFIX.byteLength));
				}
				const leaf = Number(parsed.searchParams.get("leaf"));
				const root = String(parsed.searchParams.get("root"));
				const size = Number(parsed.searchParams.get("size"));
				const seg = await honestProvider.getSegment({
					objectId,
					archiveRootDigest: root,
					archiveIndexSize: size,
					leafIndex: leaf,
				});
				const wire = encodeArchiveWireResponse({ kind: "segment", requestId: "0123456789abcdef", result: seg });
				return new Response(wire.subarray(ARCHIVE_WIRE_RESPONSE_PREFIX.byteLength));
			},
		});
		const maliciousPeerTransport: ArchiveSegmentTransport = {
			getManifest: (req) => honestProvider.getManifest(req),
			getSegment: async (req) => {
				const genuine = await honestProvider.getSegment(req);
				if (genuine.status !== "ok") return genuine;
				// Flip 1 byte in first chunk!
				const tamperedChunks = new Map<string, Uint8Array>();
				let flipped = false;
				for (const [k, v] of genuine.chunks) {
					const copy = new Uint8Array(v);
					if (!flipped && copy.byteLength > 0) {
						copy[0] = (copy[0] ?? 0) ^ 0xff;
						flipped = true;
					}
					tamperedChunks.set(k, copy);
				}
				return { ...genuine, chunks: tamperedChunks };
			},
		};
		const composite = createCompositeArchiveSegmentTransport({
			sources: [maliciousPeerTransport, mirrorTransport],
			limits: liveLimits,
			verifySegmentsBeforeAccept: true,
		});
		const manifest = required(await composite.getManifest({ objectId }), "manifest");
		const failoverSeg = await composite.getSegment({
			objectId,
			archiveRootDigest: manifest.archiveRootDigest,
			archiveIndexSize: manifest.archiveIndexSize,
			leafIndex: 0,
		});
		expect(failoverSeg.status).toBe("ok");
		expect(composite.telemetry().rejectedTamperedSources).toBe(1);
		expect(composite.telemetry().failovers).toBe(1);
		expect(composite.telemetry().verifiedSegments).toBe(1);
	}, 120_000);

	it("passes the 1,000,000-message cold-join E2E gate with 0 bootstrap archive bytes, <1% paged transfer, hot overlay, and tamper refusal", async () => {
		const directory = mkdtempSync(join(tmpdir(), "phase7a-1m-cold-join-"));
		directories.add(directory);

		const TOTAL_ARCHIVED_MESSAGES = 1_000_000;
		const EPOCH_COUNT = 200;
		const SEGMENTS_PER_EPOCH = 5;
		const RECORDS_PER_SEGMENT = 1_000;
		expect(EPOCH_COUNT * SEGMENTS_PER_EPOCH * RECORDS_PER_SEGMENT).toBe(TOTAL_ARCHIVED_MESSAGES);

		const OBJECT_ID = "creator-1m:phase7a-chat-1m-gate";
		const GENESIS_ANCHOR = "11".repeat(32);
		const AUTHOR = "aa".repeat(32);
		const keyPair = generateKeyPairSync("ed25519");
		const fallbackSignature = new Uint8Array(sign(null, Buffer.from("phase7a-1m-template-sig"), keyPair.privateKey));
		expect(fallbackSignature.byteLength).toBe(64);

		const limits: ArchiveLimits = Object.freeze({
			maxSegmentBytes: 1_048_576,
			maxRecordsPerSegment: RECORDS_PER_SEGMENT,
			chunkBytes: 524_288,
			maxChunks: 8,
			maxSegments: 32,
		});
		const capacity: ArchiveStorageCapacity = Object.freeze({
			maxArtifactBytes: 1_048_576,
			maxTotalEncodedBytes: 1_073_741_824, // 1 GiB custody ceiling
			maxArtifacts: 10_000,
			maxAppendArtifacts: 128,
			maxAppendEncodedBytes: 16_777_216,
			maxControlBytes: 65_536,
			maxReadPageEntries: 16,
			maxReadPageBytes: 1_048_576,
			maxReadHandles: 4,
			maxQueuedCalls: 32,
		});

		const sqlitePath = join(directory, "archive-1m.sqlite");
		const store = createNodeArchiveStorage({
			filename: sqlitePath,
			initialization: "create",
			objectId: OBJECT_ID,
			pinnedGenesisAnchorDigest: GENESIS_ANCHOR,
			capacity,
		});
		openArchives.add(store);

		// First: prove byte-for-byte parity on a small real epoch via produceClosedEpochArchive + deriveClosedEpochArchiveAppend!
		{
			const parityAnchorBytes = encodeCanonical({
				kind: "drp-epoch-anchor",
				protocolMajor: 3,
				objectId: OBJECT_ID,
				epoch: 0,
				aclDigest: "11".repeat(32),
				archiveIndexRoot: EMPTY_ROOT_HEX,
				blueprintDigest: "22".repeat(32),
				cryptoSuiteId: "ed25519-sha256-v3",
				cutDigest: "33".repeat(32),
				historyRoot: EMPTY_ROOT_HEX,
				historySize: 0,
				parametersDigest: "44".repeat(32),
				previousAnchor: "55".repeat(32),
				profileDigest: "66".repeat(32),
				signerSetDigest: "77".repeat(32),
				stateDigest: "88".repeat(32),
			});
			const parityAnchor = hex(hashDomain("ts-drp/epoch-anchor/v3", parityAnchorBytes));
			const vertices = new Map<string, EpochVertex>([
				[
					parityAnchor,
					{ kind: "drp-epoch-anchor", objectId: OBJECT_ID, epoch: 0, hash: parityAnchor, dependencies: [] },
				],
			]);
			const sources: ClosedArchiveSourceRecord[] = [];
			let dep = parityAnchor;
			for (let i = 0; i < 3; i++) {
				const op = {
					action: "message",
					clientOperationId: `m${i}`,
					displayTimeMs: 1_791_662_400_000 + i,
					text: `archived chat message #${i} (epoch 0)`,
				};
				const preimage = vertexCanonicalBytes({
					kind: "drp-vertex",
					protocolMajor: 3,
					objectId: OBJECT_ID,
					epoch: 0,
					anchor: parityAnchor,
					author: AUTHOR,
					authorSequence: i,
					logicalTime: i + 1,
					dependencies: [dep],
					operation: op,
				});
				const d = digestReceivedVertexPreimage(preimage);
				const vDigest = hex(d);
				const sig = new Uint8Array(sign(null, d, keyPair.privateKey));
				vertices.set(vDigest, {
					kind: "drp-vertex",
					objectId: OBJECT_ID,
					epoch: 0,
					anchor: parityAnchor,
					dependencies: [dep],
					hash: vDigest,
					operation: op,
				});
				sources.push({ vertexDigest: vDigest, exactCanonicalPreimageBytes: preimage, detachedSignature: sig });
				dep = vDigest;
			}
			const produced = await produceClosedEpochArchive({
				close: {
					exactCanonicalEpochAnchorPreimageBytes: parityAnchorBytes,
					vertices,
					frontier: [dep],
					authenticatedCanonicalPreimageByteLengths: new Map(
						sources.map((s) => [s.vertexDigest, s.exactCanonicalPreimageBytes.byteLength])
					),
					maxEpochBytes: 65_536,
					maxEpochVertices: 16,
					previousHistorySnapshot: new CompactMerkleAccumulator().snapshot(),
				},
				sourceRecords: sources,
				limits,
			});
			const derivedAppend = await deriveClosedEpochArchiveAppend({
				archive: produced,
				expectedPreviousRoot: EMPTY_ROOT_HEX,
				previousSnapshot: new CompactMerkleAccumulator().snapshot(),
				previousEndOrdinal: -1,
				limits,
			});
			const fastBuilt = buildCanonicalChatSegment({
				objectId: OBJECT_ID,
				epoch: 0,
				anchor: parityAnchor,
				author: AUTHOR,
				startOrdinal: 0,
				recordCount: 3,
				startAuthorSequence: 0,
				initialDependency: parityAnchor,
				chunkBytes: limits.chunkBytes,
				signRecord: (d) => new Uint8Array(sign(null, d, keyPair.privateKey)),
				fallbackSignature,
			});
			expect(fastBuilt.segmentDigest).toBe(produced.segments[0]?.segmentDigest);
			expect(derivedAppend.binding.targetArchiveIndexRoot).toBe(
				hex(CompactMerkleAccumulator.fromSnapshot(derivedAppend.snapshot).root())
			);
		}

		// Target sample leaves (oldest #100 -> leaf 0, middle #500,000 -> leaf 500, recent #999,900 -> leaf 999)
		// get genuine per-message Ed25519 signatures verified on cold-join readback!
		const GENUINELY_SIGNED_LEAVES = new Set([0, 500, 999]);

		const buildStartedMs = performance.now();
		const accumulator = new CompactMerkleAccumulator();
		let globalOrdinal = 0;
		let leafCounter = 0;
		let finalArchiveRoot = EMPTY_ROOT_HEX;

		for (let epoch = 0; epoch < EPOCH_COUNT; epoch++) {
			if (epoch > 0 && epoch % 20 === 0) await new Promise<void>((resolve) => setImmediate(resolve));
			const epochAnchor = hex(hashDomain("ts-drp/epoch-anchor/v3", encodeCanonical({ objectId: OBJECT_ID, epoch })));
			const closeSetRoot = hex(hashDomain("ts-drp/close-set/v3", encodeCanonical({ objectId: OBJECT_ID, epoch })));
			let dependency = epochAnchor;
			let authorSequence = 0;
			const epochSegments = [];
			for (let s = 0; s < SEGMENTS_PER_EPOCH; s++) {
				const currentLeaf = leafCounter++;
				const signRecord = GENUINELY_SIGNED_LEAVES.has(currentLeaf)
					? (d: Uint8Array) => new Uint8Array(sign(null, d, keyPair.privateKey))
					: undefined;
				const seg = buildCanonicalChatSegment({
					objectId: OBJECT_ID,
					epoch,
					anchor: epochAnchor,
					author: AUTHOR,
					startOrdinal: globalOrdinal,
					recordCount: RECORDS_PER_SEGMENT,
					startAuthorSequence: authorSequence,
					initialDependency: dependency,
					chunkBytes: limits.chunkBytes,
					...(signRecord === undefined ? {} : { signRecord }),
					fallbackSignature,
				});
				epochSegments.push(seg);
				globalOrdinal += RECORDS_PER_SEGMENT;
				authorSequence += RECORDS_PER_SEGMENT;
				dependency = seg.lastVertexDigest;
			}
			finalArchiveRoot = await commitArchiveEpoch({
				store,
				objectId: OBJECT_ID,
				pinnedGenesisAnchorDigest: GENESIS_ANCHOR,
				sourceEpoch: epoch,
				sourceAnchorDigest: epochAnchor,
				sourceCloseSetRoot: closeSetRoot,
				accumulator,
				segments: epochSegments,
			});
		}
		const buildMs = Math.round(performance.now() - buildStartedMs);

		const storeStatus = await store.inspect();
		expect(storeStatus.position.size).toBe(1_000);
		expect(storeStatus.position.lastOrdinal).toBe(TOTAL_ARCHIVED_MESSAGES - 1);
		expect(storeStatus.position.root).toBe(finalArchiveRoot);
		const totalArchiveBytes = storeStatus.storedArtifactBytes;
		expect(totalArchiveBytes).toBeGreaterThan(100_000_000); // > 100 MB genuine canonical records

		// Wire real NodeRoomNetworkAdapter peer-to-peer transport for the 1M-message archive!
		const linked = createLinkedRoomNetworkPair("creator-1m-peer", "cold-joiner-1m-peer");
		const creatorPort = linked.adapterA.open(
			OBJECT_ID,
			"creator-1m-peer",
			() => Promise.resolve(),
			() => undefined
		);
		const joinerPort = linked.adapterB.open(
			OBJECT_ID,
			"creator-1m-peer",
			() => Promise.resolve(),
			() => undefined
		);
		const storageProvider = createArchiveStorageSegmentProvider({
			store,
			objectId: OBJECT_ID,
			readEpoch: () => EPOCH_COUNT,
		});
		creatorPort.setArchiveSegmentHandler?.(storageProvider);

		let peerSegmentRequests = 0;
		const coldJoinTransport: ArchiveSegmentTransport = {
			getManifest: (req) =>
				joinerPort.requestArchiveManifest?.(
					"creator-1m-peer",
					req.signal === undefined ? {} : { signal: req.signal }
				) ?? Promise.resolve(null),
			getSegment: (req) => {
				peerSegmentRequests++;
				return (
					joinerPort.requestArchiveSegment?.(
						"creator-1m-peer",
						{
							archiveRootDigest: req.archiveRootDigest,
							archiveIndexSize: req.archiveIndexSize,
							leafIndex: req.leafIndex,
							...(req.expectedSegmentDigest === undefined ? {} : { expectedSegmentDigest: req.expectedSegmentDigest }),
						},
						req.signal === undefined ? {} : { signal: req.signal }
					) ?? Promise.resolve({ status: "unavailable" as const })
				);
			},
		};

		// Cold joiner starts with 0 pre-existing archive bytes!
		const coldClient = createChatArchiveHistoryClient({
			objectId: OBJECT_ID,
			transport: coldJoinTransport,
			limits,
			maxCachePages: 2, // Strictly bounded LRU cache (evicts when loading 3rd page!)
		});

		const liveActiveMessages: ShippingChatMessage[] = Array.from({ length: 10 }, (_, idx) => ({
			author: AUTHOR,
			clientOperationId: `m${TOTAL_ARCHIVED_MESSAGES + idx}`,
			displayTimeMs: 1_791_662_400_000 + TOTAL_ARCHIVED_MESSAGES + idx,
			text: `live active epoch ${EPOCH_COUNT} message #${TOTAL_ARCHIVED_MESSAGES + idx}`,
		}));

		// Cold-join bootstrap pin (from active epoch anchor + manifest metadata only -> 0 archive segment bytes!)
		const manifest = required(await coldJoinTransport.getManifest({ objectId: OBJECT_ID }), "1M archive manifest");
		expect(manifest.archiveRootDigest).toBe(finalArchiveRoot);
		expect(manifest.archiveIndexSize).toBe(1_000);
		expect(manifest.lastArchivedOrdinal).toBe(999_999);

		const bootResult = coldClient.bootstrapFromPin({
			objectId: OBJECT_ID,
			epoch: EPOCH_COUNT,
			archiveIndexRoot: finalArchiveRoot,
			archiveIndexSize: manifest.archiveIndexSize,
			lastArchivedOrdinal: manifest.lastArchivedOrdinal,
		});
		expect(bootResult.ok).toBe(true);

		// GATE ASSERTION 1: Cold-join bootstrap archive transfer = 0 bytes, live window renders immediately!
		const bootstrapStats = coldClient.inspect();
		expect(bootstrapStats.transferredBytes).toBe(0);
		expect(bootstrapStats.downloadedPages).toBe(0);
		expect(bootstrapStats.cachedPageCount).toBe(0);
		expect(peerSegmentRequests).toBe(0);
		expect(coldClient.mergeWithLiveWindow(liveActiveMessages)).toHaveLength(10);

		// Register hot-window edits (#999,900, #500,000, #100) and tombstones (#999,901, #500,001, #101)
		for (const editedOrdinal of [999_900, 500_000, 100]) {
			coldClient.applyEdit({
				key: chatArchiveMessageKey(AUTHOR, `m${editedOrdinal}`),
				author: AUTHOR,
				clientOperationId: `m${editedOrdinal}`,
				text: `HOT-EDITED message #${editedOrdinal}`,
				displayTimeMs: 1_791_662_400_000 + editedOrdinal,
				epoch: Math.floor(editedOrdinal / 5_000),
				ordinal: editedOrdinal,
				vertexDigest: "0".repeat(64),
				version: 2,
			});
		}
		for (const deletedOrdinal of [999_901, 500_001, 101]) {
			coldClient.applyTombstone({ key: chatArchiveMessageKey(AUTHOR, `m${deletedOrdinal}`), version: 3 });
		}
		// Attempt resurrection edit on tombstoned #500,001 -> must be strictly ignored!
		coldClient.applyEdit({
			key: chatArchiveMessageKey(AUTHOR, "m500001"),
			author: AUTHOR,
			clientOperationId: "m500001",
			text: "RESURRECTED 500001 (FORBIDDEN)",
			displayTimeMs: 1_791_662_400_000 + 500_001,
			epoch: 100,
			ordinal: 500_001,
			vertexDigest: "0".repeat(64),
			version: 999,
		});

		// GATE ASSERTION 2: On-demand Merkle-verified pagination of recent (#999,900), middle (#500,000), oldest (#100)
		const pagingStartedMs = performance.now();
		const recentPage = await coldClient.loadPageForOrdinal(999_900, { hintLeafIndex: 999 });
		const middlePage = await coldClient.loadPageForOrdinal(500_000, { hintLeafIndex: 500 });
		const oldestPage = await coldClient.loadPageForOrdinal(100, { hintLeafIndex: 0 });
		const pagingLatencyMs = Number((performance.now() - pagingStartedMs).toFixed(2));

		for (const [label, result, editedOrd, deletedOrd, expectedLeaf] of [
			["recent", recentPage, 999_900, 999_901, 999],
			["middle", middlePage, 500_000, 500_001, 500],
			["oldest", oldestPage, 100, 101, 0],
		] as const) {
			expect(result.ok, `${label} page failed`).toBe(true);
			if (!result.ok) throw new Error(result.detail);
			expect(result.leafIndex).toBe(expectedLeaf);
			expect(result.page.recordCount).toBe(RECORDS_PER_SEGMENT);
			// Verify genuine Ed25519 signature on target record!
			const targetRecord = required(
				result.page.records.find((r) => r.ordinal === editedOrd),
				`${label} target record`
			);
			expect(
				verify(
					null,
					digestReceivedVertexPreimage(targetRecord.exactCanonicalPreimageBytes),
					keyPair.publicKey,
					targetRecord.detachedSignature
				)
			).toBe(true);
			// Verify hot edit applied & tombstone omitted (never resurrected)!
			const editedMsg = required(
				result.messages.find((m) => m.ordinal === editedOrd),
				`${label} edited message`
			);
			expect(editedMsg.text).toBe(`HOT-EDITED message #${editedOrd}`);
			expect(editedMsg.edited).toBe(true);
			expect(result.messages.find((m) => m.ordinal === deletedOrd)).toBeUndefined();
			expect(result.messages.length).toBe(RECORDS_PER_SEGMENT - 1);
		}

		// GATE ASSERTION 3: Transferred bytes < 1% (strictly < 8%), bounded LRU cache <= maxCachePages!
		const postStats = coldClient.inspect();
		const pagedTransferPct = (postStats.transferredBytes / totalArchiveBytes) * 100;
		expect(postStats.downloadedPages).toBe(3);
		expect(postStats.cachedPageCount).toBe(2); // maxCachePages = 2 enforced via LRU eviction!
		expect(postStats.cachedLeafIndices).toEqual([500, 0]); // leaf 999 evicted when leaf 0 loaded
		expect(pagedTransferPct).toBeLessThan(1.0);
		expect(pagedTransferPct).toBeLessThan(8.0);

		// GATE ASSERTION 4: Adversarial fail-closed checks (tampered chunk, forged Merkle proof, stale pin, withheld vs uncommitted)
		// 4a: Tampered segment chunk bytes from malicious peer -> strictly refused, never cached!
		const tamperedChunkClient = createChatArchiveHistoryClient({
			objectId: OBJECT_ID,
			transport: {
				getManifest: (req) => storageProvider.getManifest(req),
				getSegment: async (req) => {
					const genuine = await storageProvider.getSegment(req);
					if (genuine.status !== "ok") return genuine;
					const badChunks = new Map<string, Uint8Array>();
					for (const [k, v] of genuine.chunks) {
						const mutated = new Uint8Array(v);
						mutated[Math.floor(mutated.byteLength / 2)] = (mutated[Math.floor(mutated.byteLength / 2)] ?? 0) ^ 0x55;
						badChunks.set(k, mutated);
					}
					return { ...genuine, chunks: badChunks };
				},
			},
			limits,
			maxCachePages: 2,
		});
		expect(
			tamperedChunkClient.bootstrapFromPin({
				objectId: OBJECT_ID,
				epoch: EPOCH_COUNT,
				archiveIndexRoot: finalArchiveRoot,
				archiveIndexSize: 1_000,
				lastArchivedOrdinal: 999_999,
			}).ok
		).toBe(true);
		const badChunkRes = await tamperedChunkClient.loadPage(500);
		expect(badChunkRes).toMatchObject({ ok: false, code: "ARCHIVE_PROOF_INVALID" });
		expect(tamperedChunkClient.inspect().cachedPageCount).toBe(0);
		expect(tamperedChunkClient.inspect().rejectedBadPages).toBe(1);

		// 4b: Forged Merkle audit path from malicious mirror -> strictly refused, never cached!
		const forgedProofClient = createChatArchiveHistoryClient({
			objectId: OBJECT_ID,
			transport: {
				getManifest: (req) => storageProvider.getManifest(req),
				getSegment: async (req) => {
					const genuine = await storageProvider.getSegment(req);
					if (genuine.status !== "ok") return genuine;
					const forgedAuditPath = genuine.merkleProof.auditPath.map((node, idx) => {
						const copy = new Uint8Array(node);
						if (idx === 0) copy[0] = (copy[0] ?? 0) ^ 0x01;
						return copy;
					});
					return { ...genuine, merkleProof: { ...genuine.merkleProof, auditPath: forgedAuditPath } };
				},
			},
			limits,
			maxCachePages: 2,
		});
		expect(
			forgedProofClient.bootstrapFromPin({
				objectId: OBJECT_ID,
				epoch: EPOCH_COUNT,
				archiveIndexRoot: finalArchiveRoot,
				archiveIndexSize: 1_000,
				lastArchivedOrdinal: 999_999,
			}).ok
		).toBe(true);
		const badProofRes = await forgedProofClient.loadPage(0);
		expect(badProofRes).toMatchObject({ ok: false, code: "ARCHIVE_PROOF_INVALID" });
		expect(forgedProofClient.inspect().cachedPageCount).toBe(0);
		expect(forgedProofClient.inspect().rejectedBadPages).toBe(1);

		// 4c: Stale pin rollback strictly refused (G6/G24)
		expect(
			coldClient.bootstrapFromPin({
				objectId: OBJECT_ID,
				epoch: EPOCH_COUNT - 1,
				archiveIndexRoot: "ff".repeat(32),
				archiveIndexSize: 995,
				lastArchivedOrdinal: 994_999,
			})
		).toMatchObject({ ok: false, code: "ARCHIVE_PIN_STALE_ROLLBACK" });

		// 4d: Certified withheld segment vs uncommitted leaf strictly distinguished
		const withholdingClient = createChatArchiveHistoryClient({
			objectId: OBJECT_ID,
			transport: {
				getManifest: () => Promise.resolve(manifest),
				getSegment: (req) =>
					req.leafIndex >= req.archiveIndexSize
						? Promise.resolve({ status: "uncommitted" as const })
						: Promise.resolve({ status: "unavailable" as const, reason: "withheld by peer" }),
			},
			limits,
			maxCachePages: 2,
		});
		expect(
			withholdingClient.bootstrapFromPin({
				objectId: OBJECT_ID,
				epoch: EPOCH_COUNT,
				archiveIndexRoot: finalArchiveRoot,
				archiveIndexSize: 1_000,
				lastArchivedOrdinal: 999_999,
			}).ok
		).toBe(true);
		expect(await withholdingClient.loadPage(42)).toMatchObject({ ok: false, code: "CERTIFIED_UNAVAILABLE" });
		expect(await withholdingClient.loadPage(1_000)).toMatchObject({ ok: false, code: "ARCHIVE_UNCOMMITTED" });

		// Verify RSS telemetry and emit structured summary
		const rssMiB = Number((process.memoryUsage().rss / (1024 * 1024)).toFixed(1));
		expect(rssMiB).toBeLessThan(2048); // strictly bounded RAM
		console.info(
			`[PHASE7A-1M-GATE] ${JSON.stringify({
				totalMessages: TOTAL_ARCHIVED_MESSAGES,
				epochs: EPOCH_COUNT,
				segments: storeStatus.position.size,
				totalArchiveBytes,
				bootstrapArchiveBytes: bootstrapStats.transferredBytes,
				pagedLeaves: [999, 500, 0],
				pagedTransferredBytes: postStats.transferredBytes,
				pagedTransferPct: Number(pagedTransferPct.toFixed(4)),
				buildMs,
				pagingLatencyMs,
				rssMiB,
				cachedPagesAfter3Loads: postStats.cachedPageCount,
				maxCachePages: postStats.maxCachePages,
				tamperRefused: true,
			})}`
		);
	}, 180_000);

	it("preserves identical verified demand-paging, hot overlay, and tamper refusal against Browser IDB ArchiveStorage", async () => {
		const OBJECT_ID = "creator-idb:phase7a-browser-parity";
		const GENESIS_ANCHOR = "22".repeat(32);
		const AUTHOR = "bb".repeat(32);
		const keyPair = generateKeyPairSync("ed25519");
		const fallbackSignature = new Uint8Array(sign(null, Buffer.from("idb-parity-sig"), keyPair.privateKey));

		const limits: ArchiveLimits = Object.freeze({
			maxSegmentBytes: 65_536,
			maxRecordsPerSegment: 20,
			chunkBytes: 16_384,
			maxChunks: 8,
			maxSegments: 16,
		});
		const capacity: ArchiveStorageCapacity = Object.freeze({
			maxArtifactBytes: 65_536,
			maxTotalEncodedBytes: 2_097_152,
			maxArtifacts: 256,
			maxAppendArtifacts: 32,
			maxAppendEncodedBytes: 262_144,
			maxControlBytes: 16_384,
			maxReadPageEntries: 8,
			maxReadPageBytes: 65_536,
			maxReadHandles: 2,
			maxQueuedCalls: 16,
		});

		const idbStore = await createBrowserArchiveStorage({
			databaseName: `phase7a-idb-parity-${Date.now()}`,
			initialization: "create",
			objectId: OBJECT_ID,
			pinnedGenesisAnchorDigest: GENESIS_ANCHOR,
			capacity,
		});
		openArchives.add(idbStore);

		const accumulator = new CompactMerkleAccumulator();
		let ordinal = 0;
		let finalRoot = EMPTY_ROOT_HEX;
		for (let epoch = 0; epoch < 5; epoch++) {
			const epochAnchor = hex(hashDomain("ts-drp/epoch-anchor/v3", encodeCanonical({ objectId: OBJECT_ID, epoch })));
			const closeSetRoot = hex(hashDomain("ts-drp/close-set/v3", encodeCanonical({ objectId: OBJECT_ID, epoch })));
			const seg = buildCanonicalChatSegment({
				objectId: OBJECT_ID,
				epoch,
				anchor: epochAnchor,
				author: AUTHOR,
				startOrdinal: ordinal,
				recordCount: 20,
				startAuthorSequence: 0,
				initialDependency: epochAnchor,
				chunkBytes: limits.chunkBytes,
				signRecord: (d) => new Uint8Array(sign(null, d, keyPair.privateKey)),
				fallbackSignature,
			});
			ordinal += 20;
			finalRoot = await commitArchiveEpoch({
				store: idbStore,
				objectId: OBJECT_ID,
				pinnedGenesisAnchorDigest: GENESIS_ANCHOR,
				sourceEpoch: epoch,
				sourceAnchorDigest: epochAnchor,
				sourceCloseSetRoot: closeSetRoot,
				accumulator,
				segments: [seg],
			});
		}

		const idbProvider = createArchiveStorageSegmentProvider({
			store: idbStore,
			objectId: OBJECT_ID,
			readEpoch: () => 5,
		});
		const client = createChatArchiveHistoryClient({
			objectId: OBJECT_ID,
			transport: idbProvider,
			limits,
			maxCachePages: 2,
		});

		const manifest = required(await idbProvider.getManifest({ objectId: OBJECT_ID }), "IDB archive manifest");
		expect(manifest.archiveRootDigest).toBe(finalRoot);
		expect(manifest.archiveIndexSize).toBe(5);
		expect(manifest.lastArchivedOrdinal).toBe(99);

		expect(
			client.bootstrapFromPin({
				objectId: OBJECT_ID,
				epoch: 5,
				archiveIndexRoot: finalRoot,
				archiveIndexSize: 5,
				lastArchivedOrdinal: 99,
			}).ok
		).toBe(true);
		expect(client.inspect().transferredBytes).toBe(0);

		// Hot edit ordinal 45, hot tombstone ordinal 46
		client.applyEdit({
			key: chatArchiveMessageKey(AUTHOR, "m45"),
			author: AUTHOR,
			clientOperationId: "m45",
			text: "IDB HOT-EDITED #45",
			displayTimeMs: 1_791_662_400_045,
			epoch: 2,
			ordinal: 45,
			vertexDigest: "0".repeat(64),
			version: 2,
		});
		client.applyTombstone({ key: chatArchiveMessageKey(AUTHOR, "m46"), version: 2 });

		const loaded = await client.loadPageForOrdinal(45);
		expect(loaded.ok).toBe(true);
		if (!loaded.ok) throw new Error(loaded.detail);
		expect(loaded.leafIndex).toBe(2);
		expect(loaded.messages.find((m) => m.ordinal === 45)?.text).toBe("IDB HOT-EDITED #45");
		expect(loaded.messages.find((m) => m.ordinal === 46)).toBeUndefined();
		expect(client.inspect().downloadedPages).toBe(1);

		// Verify inclusion proof directly via verifyArchiveIndexEntry as well
		const rawSeg = await idbProvider.getSegment({
			objectId: OBJECT_ID,
			archiveRootDigest: finalRoot,
			archiveIndexSize: 5,
			leafIndex: 2,
		});
		expect(rawSeg.status).toBe("ok");
		if (rawSeg.status === "ok") {
			expect(verifyArchiveIndexEntry(rawSeg.exactCanonicalEntryBytes, rawSeg.merkleProof, finalRoot)).toBe(true);
		}
	}, 60_000);

	it("passes the 1,000,000-message v2 columnar (drp-columnar-v1) cold-join E2E gate with ~8-10x archive compression, ultra-compact content-only scrollback, and full Ed25519 audit parity", async () => {
		const directory = mkdtempSync(join(tmpdir(), "phase7a-1m-v2-columnar-"));
		directories.add(directory);

		const TOTAL_ARCHIVED_MESSAGES = 1_000_000;
		const EPOCH_COUNT = 200;
		const SEGMENTS_PER_EPOCH = 5;
		const RECORDS_PER_SEGMENT = 1_000;
		expect(EPOCH_COUNT * SEGMENTS_PER_EPOCH * RECORDS_PER_SEGMENT).toBe(TOTAL_ARCHIVED_MESSAGES);

		const OBJECT_ID = "creator-1m:phase7a-chat-1m-v2-columnar";
		const GENESIS_ANCHOR = "11".repeat(32);
		const AUTHOR = "aa".repeat(32);
		const keyPair = generateKeyPairSync("ed25519");
		const fallbackSignature = new Uint8Array(sign(null, Buffer.from("phase7a-1m-v2-template-sig"), keyPair.privateKey));

		const limits: ArchiveLimits = Object.freeze({
			maxSegmentBytes: 1_048_576,
			maxRecordsPerSegment: RECORDS_PER_SEGMENT,
			chunkBytes: 524_288,
			maxChunks: 8,
			maxSegments: 32,
		});
		const capacity: ArchiveStorageCapacity = Object.freeze({
			maxArtifactBytes: 1_048_576,
			maxTotalEncodedBytes: 268_435_456, // 256 MiB ceiling (v1 required 663.6 MiB!)
			maxArtifacts: 10_000,
			maxAppendArtifacts: 128,
			maxAppendEncodedBytes: 4_194_304,
			maxControlBytes: 65_536,
			maxReadPageEntries: 16,
			maxReadPageBytes: 1_048_576,
			maxReadHandles: 4,
			maxQueuedCalls: 32,
		});

		const sqlitePath = join(directory, "archive-1m-v2.sqlite");
		const store = createNodeArchiveStorage({
			filename: sqlitePath,
			initialization: "create",
			objectId: OBJECT_ID,
			pinnedGenesisAnchorDigest: GENESIS_ANCHOR,
			capacity,
		});
		openArchives.add(store);

		// First: prove byte-for-byte parity between buildArchiveSegmentV2 and produceClosedEpochArchive({ schemaVersion: 2 })!
		{
			const parityAnchorBytes = encodeCanonical({
				kind: "drp-epoch-anchor",
				protocolMajor: 3,
				objectId: OBJECT_ID,
				epoch: 0,
				aclDigest: "11".repeat(32),
				archiveIndexRoot: EMPTY_ROOT_HEX,
				blueprintDigest: "22".repeat(32),
				cryptoSuiteId: "ed25519-sha256-v3",
				cutDigest: "33".repeat(32),
				historyRoot: EMPTY_ROOT_HEX,
				historySize: 0,
				parametersDigest: "44".repeat(32),
				previousAnchor: "55".repeat(32),
				profileDigest: "66".repeat(32),
				signerSetDigest: "77".repeat(32),
				stateDigest: "88".repeat(32),
			});
			const parityAnchor = hex(hashDomain("ts-drp/epoch-anchor/v3", parityAnchorBytes));
			const vertices = new Map<string, EpochVertex>([
				[
					parityAnchor,
					{ kind: "drp-epoch-anchor", objectId: OBJECT_ID, epoch: 0, hash: parityAnchor, dependencies: [] },
				],
			]);
			const sources: ClosedArchiveSourceRecord[] = [];
			const orderedRecords = [];
			let dep = parityAnchor;
			for (let i = 0; i < 3; i++) {
				const op = {
					action: "message",
					clientOperationId: `m${i}`,
					displayTimeMs: 1_791_662_400_000 + i,
					text: `archived chat message #${i} (epoch 0)`,
				};
				const preimage = vertexCanonicalBytes({
					kind: "drp-vertex",
					protocolMajor: 3,
					objectId: OBJECT_ID,
					epoch: 0,
					anchor: parityAnchor,
					author: AUTHOR,
					authorSequence: i,
					logicalTime: i + 1,
					dependencies: [dep],
					operation: op,
				});
				const d = digestReceivedVertexPreimage(preimage);
				const vDigest = hex(d);
				const sig = new Uint8Array(sign(null, d, keyPair.privateKey));
				vertices.set(vDigest, {
					kind: "drp-vertex",
					objectId: OBJECT_ID,
					epoch: 0,
					anchor: parityAnchor,
					dependencies: [dep],
					hash: vDigest,
					operation: op,
				});
				sources.push({ vertexDigest: vDigest, exactCanonicalPreimageBytes: preimage, detachedSignature: sig });
				orderedRecords.push({
					ordinal: i,
					vertexDigest: vDigest,
					exactCanonicalPreimageBytes: preimage,
					detachedSignature: sig,
				});
				dep = vDigest;
			}
			const producedV2 = await produceClosedEpochArchive({
				close: {
					exactCanonicalEpochAnchorPreimageBytes: parityAnchorBytes,
					vertices,
					frontier: [dep],
					authenticatedCanonicalPreimageByteLengths: new Map(
						sources.map((s) => [s.vertexDigest, s.exactCanonicalPreimageBytes.byteLength])
					),
					maxEpochBytes: 65_536,
					maxEpochVertices: 16,
					previousHistorySnapshot: new CompactMerkleAccumulator().snapshot(),
				},
				sourceRecords: sources,
				limits,
				schemaVersion: 2,
			});
			const directV2 = buildArchiveSegmentV2({
				objectId: OBJECT_ID,
				epoch: 0,
				records: orderedRecords,
				limits,
			});
			expect(directV2.segmentDigest).toBe(producedV2.segments[0]?.segmentDigest);
			const derivedAppend = await deriveClosedEpochArchiveAppend({
				archive: producedV2,
				expectedPreviousRoot: EMPTY_ROOT_HEX,
				previousSnapshot: new CompactMerkleAccumulator().snapshot(),
				previousEndOrdinal: -1,
				limits,
			});
			expect(derivedAppend.binding.targetArchiveIndexRoot).toBe(
				hex(CompactMerkleAccumulator.fromSnapshot(derivedAppend.snapshot).root())
			);
		}

		const GENUINELY_SIGNED_LEAVES = new Set([0, 500, 999]);
		const buildStartedMs = performance.now();
		const accumulator = new CompactMerkleAccumulator();
		let globalOrdinal = 0;
		let leafCounter = 0;
		let finalArchiveRoot = EMPTY_ROOT_HEX;
		let totalContentChunkBytes = 0;
		let totalSignatureChunkBytes = 0;
		let segmentBuildMs = 0;

		for (let epoch = 0; epoch < EPOCH_COUNT; epoch++) {
			if (epoch > 0 && epoch % 20 === 0) await new Promise<void>((resolve) => setImmediate(resolve));
			const epochAnchor = hex(hashDomain("ts-drp/epoch-anchor/v3", encodeCanonical({ objectId: OBJECT_ID, epoch })));
			const closeSetRoot = hex(hashDomain("ts-drp/close-set/v3", encodeCanonical({ objectId: OBJECT_ID, epoch })));
			let dependency = epochAnchor;
			let authorSequence = 0;
			const epochSegments = [];
			for (let s = 0; s < SEGMENTS_PER_EPOCH; s++) {
				const currentLeaf = leafCounter++;
				const signRecord = GENUINELY_SIGNED_LEAVES.has(currentLeaf)
					? (d: Uint8Array) => new Uint8Array(sign(null, d, keyPair.privateKey))
					: undefined;
				const records = new Array<{
					ordinal: number;
					vertexDigest: string;
					exactCanonicalPreimageBytes: Uint8Array;
					detachedSignature: Uint8Array;
				}>(RECORDS_PER_SEGMENT);
				for (let i = 0; i < RECORDS_PER_SEGMENT; i++) {
					const ordinal = globalOrdinal + i;
					const seq = authorSequence + i;
					const operation = {
						action: "message",
						clientOperationId: `m${ordinal}`,
						displayTimeMs: 1_791_662_400_000 + ordinal,
						text: `archived chat message #${ordinal} (epoch ${epoch})`,
					};
					const preimage = vertexCanonicalBytes({
						kind: "drp-vertex",
						protocolMajor: 3,
						objectId: OBJECT_ID,
						epoch,
						anchor: epochAnchor,
						author: AUTHOR,
						authorSequence: seq,
						logicalTime: seq + 1,
						dependencies: [dependency],
						operation,
					});
					const digestBytes = digestReceivedVertexPreimage(preimage);
					const vertexDigest = hex(digestBytes);
					const detachedSignature = signRecord !== undefined ? signRecord(digestBytes) : fallbackSignature;
					records[i] = {
						ordinal,
						vertexDigest,
						exactCanonicalPreimageBytes: preimage,
						detachedSignature,
					};
					dependency = vertexDigest;
				}
				const segStartMs = performance.now();
				const seg = buildArchiveSegmentV2({
					objectId: OBJECT_ID,
					epoch,
					records,
					limits,
				});
				segmentBuildMs += performance.now() - segStartMs;
				expect(seg.chunks).toHaveLength(2);
				totalContentChunkBytes += required(seg.chunks[0], "content chunk").bytes.byteLength;
				totalSignatureChunkBytes += required(seg.chunks[1], "signature chunk").bytes.byteLength;

				const segmentRef: ArchiveArtifactRef = {
					kind: "segment",
					digest: seg.segmentDigest,
					byteLength: seg.exactCanonicalDescriptorBytes.byteLength,
				};
				const indexEntryRef: ArchiveArtifactRef = {
					kind: "index-entry",
					digest: blobDigestHex(seg.exactCanonicalIndexEntryBytes),
					byteLength: seg.exactCanonicalIndexEntryBytes.byteLength,
				};
				const artifacts: Array<{ ref: ArchiveArtifactRef; bytes: Uint8Array }> = [
					{ ref: segmentRef, bytes: seg.exactCanonicalDescriptorBytes },
					{ ref: indexEntryRef, bytes: seg.exactCanonicalIndexEntryBytes },
					...seg.chunks.map((ch) => ({
						ref: {
							kind: "chunk" as const,
							digest: ch.digest,
							byteLength: ch.bytes.byteLength,
							startOrdinal: seg.startOrdinal,
							chunkIndex: ch.index,
						},
						bytes: ch.bytes,
					})),
				];
				epochSegments.push({
					indexEntryBytes: seg.exactCanonicalIndexEntryBytes,
					indexEntryRef,
					artifacts,
				});
				globalOrdinal += RECORDS_PER_SEGMENT;
				authorSequence += RECORDS_PER_SEGMENT;
			}
			finalArchiveRoot = await commitArchiveEpoch({
				store,
				objectId: OBJECT_ID,
				pinnedGenesisAnchorDigest: GENESIS_ANCHOR,
				sourceEpoch: epoch,
				sourceAnchorDigest: epochAnchor,
				sourceCloseSetRoot: closeSetRoot,
				accumulator,
				segments: epochSegments,
			});
		}
		const buildMs = Math.round(performance.now() - buildStartedMs);

		const storeStatus = await store.inspect();
		expect(storeStatus.position.size).toBe(1_000);
		expect(storeStatus.position.lastOrdinal).toBe(TOTAL_ARCHIVED_MESSAGES - 1);
		expect(storeStatus.position.root).toBe(finalArchiveRoot);
		const totalArchiveBytes = storeStatus.storedArtifactBytes;
		const totalArchiveMiB = Number((totalArchiveBytes / (1024 * 1024)).toFixed(2));
		// Target: ~67–85 MiB for 1,000,000 messages (8–10× smaller than 663.6 MiB v1!)
		expect(totalArchiveMiB).toBeLessThan(90);

		// 1) Content-Only Scrollback Fast Path: reads ONLY `contentChunk` (chunk 0) directly from
		// SQLite ArchiveStorage — ZERO `signatureChunk` bytes are ever read from disk or transferred!
		const storageProvider = createArchiveStorageSegmentProvider({
			store,
			objectId: OBJECT_ID,
			readEpoch: () => EPOCH_COUNT,
		});
		let signatureChunksReadFromStore = 0;
		const contentOnlySource: UntrustedArchivePageSource = {
			async fetchLeafPage(req): Promise<UntrustedArchivePageFetchResult> {
				const st = await store.inspect();
				if (req.leafIndex >= req.archiveIndexSize) return { status: "uncommitted" };
				if (st.position.root !== req.archiveIndexRoot || st.position.size !== req.archiveIndexSize) {
					return { status: "unavailable", reason: "root mismatch" };
				}
				const reader = await store.acquireRead(st.position);
				try {
					const page = await reader.readIndexPage({
						afterLeafIndex: req.leafIndex === 0 ? null : req.leafIndex - 1,
						limit: 1,
					});
					const entry = page[0];
					if (entry === undefined || entry.leafIndex !== req.leafIndex) {
						return { status: "unavailable", reason: "missing index leaf" };
					}
					const decodedEntry = decodeCanonical(entry.exactCanonicalEntryBytes) as Record<string, unknown>;
					const segmentDigest = String(decodedEntry.segmentDigest);
					const descriptorRef = await reader.lookupArtifact(segmentDigest);
					const exactCanonicalDescriptorBytes = await reader.readArtifact(descriptorRef);
					const plan = inspectArchiveSegmentChunkPlan({
						exactCanonicalDescriptorBytes,
						expectedSegmentDigest: segmentDigest,
						limits,
					});
					const wantDigests =
						req.readMode === "content-only" && plan.schemaVersion === 2
							? plan.contentChunkDigests
							: [...plan.contentChunkDigests, ...plan.signatureChunkDigests];
					const sigDigestSet = new Set(plan.signatureChunkDigests);
					const selectedChunks = new Map<string, Uint8Array>();
					let chunkBytes = 0;
					for (const chunkDigest of wantDigests) {
						if (sigDigestSet.has(chunkDigest)) signatureChunksReadFromStore++;
						const chunkRef = await reader.lookupArtifact(chunkDigest);
						const bytes = await reader.readArtifact(chunkRef);
						selectedChunks.set(chunkDigest, bytes);
						chunkBytes += bytes.byteLength;
					}
					await reader.check();
					return {
						status: "ok",
						page: {
							exactCanonicalEntryBytes: entry.exactCanonicalEntryBytes,
							proof: {
								leafIndex: entry.proof.leafIndex,
								treeSize: entry.proof.treeSize,
								auditPath: entry.proof.auditPath.map((node) => new Uint8Array(node)),
							},
							exactCanonicalDescriptorBytes,
							chunks: selectedChunks,
						},
						transferredBytes:
							entry.exactCanonicalEntryBytes.byteLength +
							entry.proof.auditPath.length * 32 +
							exactCanonicalDescriptorBytes.byteLength +
							chunkBytes,
					};
				} finally {
					await reader.release();
				}
			},
		};

		const scrollbackPager = createVerifiedArchiveContentPager<{ id: string; text: string }>({
			objectId: OBJECT_ID,
			maxCachePages: 2,
			limits,
			source: contentOnlySource,
			extract: (rec) => {
				const dec = decodeCanonical(rec.exactCanonicalPreimageBytes) as Record<string, unknown>;
				const op = dec.operation as Record<string, unknown>;
				return {
					key: `${String(dec.author)}/${String(op.clientOperationId)}`,
					value: { id: String(op.clientOperationId), text: String(op.text) },
				};
			},
		});
		expect(
			scrollbackPager.bootstrap({
				objectId: OBJECT_ID,
				epoch: EPOCH_COUNT,
				archiveIndexRoot: finalArchiveRoot,
				archiveIndexSize: 1_000,
				lastArchivedOrdinal: 999_999,
			}).ok
		).toBe(true);
		expect(scrollbackPager.inspect().transferredBytes).toBe(0);

		scrollbackPager.applyOverlay({
			kind: "edit",
			key: `${AUTHOR}/m500000`,
			value: { id: "m500000", text: "HOT-EDITED V2 #500000" },
			version: 2,
		});
		scrollbackPager.applyOverlay({ kind: "tombstone", key: `${AUTHOR}/m500001`, version: 3 });

		const scrollStartMs = performance.now();
		const scRecent = await scrollbackPager.getPage(999);
		const scMiddle = await scrollbackPager.getPage(500);
		const scOldest = await scrollbackPager.getPage(0);
		const scrollbackPagingLatencyMs = Number((performance.now() - scrollStartMs).toFixed(2));
		expect(scRecent.ok && scMiddle.ok && scOldest.ok).toBe(true);
		if (scMiddle.ok) {
			expect(scMiddle.page.schemaVersion).toBe(2);
			expect(scMiddle.items.find((it) => it.ordinal === 500_000)).toMatchObject({
				status: "edited",
				value: { text: "HOT-EDITED V2 #500000" },
			});
			expect(scMiddle.items.find((it) => it.ordinal === 500_001)).toMatchObject({ status: "tombstoned" });
		}
		const scrollbackStats = scrollbackPager.inspect();
		const scrollback3PageKiB = Number((scrollbackStats.transferredBytes / 1024).toFixed(2));
		const scrollbackBytesPerMsg = Number((scrollbackStats.transferredBytes / 3_000).toFixed(2));
		// Target: ~21–75 KiB for 3,000 messages (< 25 B/msg, beating Automerge's 30 B/msg WITH 0 B bootstrap + Merkle!)
		expect(scrollback3PageKiB).toBeLessThan(75);
		expect(scrollbackBytesPerMsg).toBeLessThan(30);
		expect(scrollbackStats.cachedPageCount).toBe(2);
		expect(signatureChunksReadFromStore).toBe(0);

		// 2) Full Cryptographic Audit over live NodeRoomNetworkAdapter + createChatArchiveHistoryClient (fetches BOTH chunks + verifies Ed25519!)
		const linked = createLinkedRoomNetworkPair("creator-1m-v2-peer", "cold-joiner-1m-v2-peer");
		const creatorPort = linked.adapterA.open(
			OBJECT_ID,
			"creator-1m-v2-peer",
			() => Promise.resolve(),
			() => undefined
		);
		const joinerPort = linked.adapterB.open(
			OBJECT_ID,
			"creator-1m-v2-peer",
			() => Promise.resolve(),
			() => undefined
		);
		creatorPort.setArchiveSegmentHandler?.(storageProvider);
		const fullTransport: ArchiveSegmentTransport = {
			getManifest: (req) =>
				joinerPort.requestArchiveManifest?.(
					"creator-1m-v2-peer",
					req.signal === undefined ? {} : { signal: req.signal }
				) ?? Promise.resolve(null),
			getSegment: (req) =>
				joinerPort.requestArchiveSegment?.(
					"creator-1m-v2-peer",
					{
						archiveRootDigest: req.archiveRootDigest,
						archiveIndexSize: req.archiveIndexSize,
						leafIndex: req.leafIndex,
					},
					req.signal === undefined ? {} : { signal: req.signal }
				) ?? Promise.resolve({ status: "unavailable" as const }),
		};
		const auditClient = createChatArchiveHistoryClient({
			objectId: OBJECT_ID,
			transport: fullTransport,
			limits,
			maxCachePages: 2,
		});
		expect(
			auditClient.bootstrapFromPin({
				objectId: OBJECT_ID,
				epoch: EPOCH_COUNT,
				archiveIndexRoot: finalArchiveRoot,
				archiveIndexSize: 1_000,
				lastArchivedOrdinal: 999_999,
			}).ok
		).toBe(true);
		const fullStartMs = performance.now();
		const auditRecent = await auditClient.loadPageForOrdinal(999_900, { hintLeafIndex: 999 });
		const auditMiddle = await auditClient.loadPageForOrdinal(500_000, { hintLeafIndex: 500 });
		const auditOldest = await auditClient.loadPageForOrdinal(100, { hintLeafIndex: 0 });
		const fullAuditPagingLatencyMs = Number((performance.now() - fullStartMs).toFixed(2));
		for (const [res, targetOrd] of [
			[auditRecent, 999_900],
			[auditMiddle, 500_000],
			[auditOldest, 100],
		] as const) {
			expect(res.ok).toBe(true);
			if (!res.ok) throw new Error(res.detail);
			const targetRec = required(
				res.page.records.find((r) => r.ordinal === targetOrd),
				`v2 audit target record ${targetOrd}`
			);
			expect(
				verify(
					null,
					digestReceivedVertexPreimage(targetRec.exactCanonicalPreimageBytes),
					keyPair.publicKey,
					targetRec.detachedSignature
				)
			).toBe(true);
		}
		const fullAuditStats = auditClient.inspect();
		const fullAudit3PageKiB = Number((fullAuditStats.transferredBytes / 1024).toFixed(2));

		// 3) Coarse WASM Batch Ed25519 Audit over all 1,000 genuinely signed records of leaf 500!
		const pubKeyRaw = new Uint8Array(keyPair.publicKey.export({ format: "der", type: "spki" }).subarray(-32));
		expect(auditMiddle.ok).toBe(true);
		let batchAudit1000SigsMs = 0;
		if (auditMiddle.ok) {
			const batchStartMs = performance.now();
			const batchAudit = await verifyArchiveSegmentSignaturesBatch({
				records: auditMiddle.page.records,
				resolvePublicKey: () => pubKeyRaw,
			});
			batchAudit1000SigsMs = Number((performance.now() - batchStartMs).toFixed(2));
			expect(batchAudit.allValid).toBe(true);
			expect(batchAudit.verifiedCount).toBe(RECORDS_PER_SEGMENT);
			expect(batchAudit.failedIndices).toEqual([]);
			expect(batchAudit.backend).toBe("wasm-batch");
		}

		console.info(
			`[PHASE7A-1M-V2-COLUMNAR-GATE] ${JSON.stringify({
				schemaVersion: 2,
				totalMessages: TOTAL_ARCHIVED_MESSAGES,
				epochs: EPOCH_COUNT,
				segments: storeStatus.position.size,
				totalArchiveBytes,
				totalArchiveMiB,
				bytesPerMsg: Number((totalArchiveBytes / TOTAL_ARCHIVED_MESSAGES).toFixed(2)),
				totalContentChunkMiB: Number((totalContentChunkBytes / (1024 * 1024)).toFixed(2)),
				totalSignatureChunkMiB: Number((totalSignatureChunkBytes / (1024 * 1024)).toFixed(2)),
				bootstrapArchiveBytes: 0,
				scrollback3PageBytes: scrollbackStats.transferredBytes,
				scrollback3PageKiB,
				scrollbackBytesPerMsg,
				scrollbackPagingLatencyMs,
				fullAudit3PageBytes: fullAuditStats.transferredBytes,
				fullAudit3PageKiB,
				fullAuditPagingLatencyMs,
				batchAudit1000SigsMs,
				segmentBuildMs: Math.round(segmentBuildMs),
				buildMs,
			})}`
		);
	}, 180_000);
});
