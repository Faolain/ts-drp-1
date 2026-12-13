/* eslint-disable @typescript-eslint/explicit-function-return-type -- Wave-2 live-wiring regression suite. */
import { ed25519 } from "@noble/curves/ed25519.js";
import { encodeCanonical, hashDomain } from "@ts-drp/canonical";
import {
	type ArchiveLimits,
	type ArchiveMirrorProbeResponse,
	type ArchiveRecord,
	buildArchiveSegmentV2,
	type ClosedArchiveSourceRecord,
	CompactMerkleAccumulator,
	createVerifiedArchiveContentPager,
	type DecodedRleAvailabilityBitmap,
	decodeRleAvailabilityBitmap,
	EMPTY_MERKLE_ROOT,
	encodeRleAvailabilityBitmap,
	type EpochVertex,
	fetchVerifiedArchiveContentPage,
	fetchVerifiedArchivePage,
	inspectArchiveSegmentChunkPlan,
	MAX_RLE_AVAILABILITY_BITMAP_BYTES,
	MAX_RLE_AVAILABILITY_SEGMENTS,
	produceClosedEpochArchive,
	RLE_AVAILABILITY_BITMAP_VERSION,
	type VerifiedArchiveContentPageResult,
} from "@ts-drp/compaction";
import { durableIssuanceSequenceBlocksForStore } from "@ts-drp/issuance-store/maintenance";
import {
	createSaltedHeadBloomFilter,
	decodeBloomSyncRequest,
	DRP_BLOOM_SYNC_PROTOCOL,
	DRP_BLOOM_SYNC_PROTOCOLS,
	DRP_HEADS_CHUNK_PROTOCOL,
	DRP_MESSAGE_PROTOCOL,
	DRP_SYNC_PROTOCOLS,
	DRPNetworkNode,
	encodeBloomSyncRequest,
	isDirectSyncIngress,
	selectSyncProtocolsForHeads,
	SYNC_BLOOM_MAX_ITEMS,
	SYNC_BLOOM_SALT_BYTES,
} from "@ts-drp/network";
import { vertexCanonicalBytes } from "@ts-drp/protocol-v3/internal/received-vertex-authentication";
import {
	type ArchiveAppendDeclaration,
	type ArchiveArtifactRef,
	type ArchiveStorage,
	digestBlob,
} from "@ts-drp/storage";
import { Message, MessageType, Sync } from "@ts-drp/types";
import { generateKeyPairSync, sign } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import { fakeNetwork } from "./fixtures/phase-4b-v3/live-snapshot.js";
import { requiredValue } from "./fixtures/required-value.js";
import {
	closeFixtures,
	directories as fixtureDirectories,
	heads,
	hex,
	rooms,
} from "./fixtures/track-m/room-retention-fixture.js";
import { readinessHoldRoom } from "./fixtures/track-x/readiness-hold-room.js";
import { createV3RoomSession, waitForV3RoomStartupForDiagnostics } from "../examples/v3-room/src/index.js";
import { createRecoverableFinalitySigner } from "../packages/keychain/src/finality.js";
import { NodeEphemeralAdapter } from "../packages/node/src/ephemeral.js";
import {
	ARCHIVE_WIRE_RESPONSE_PREFIX,
	type ArchiveSegmentFetchRequest,
	type ArchiveSegmentTransport,
	createArchiveStorageSegmentProvider,
	createCompositeArchiveSegmentTransport,
	createHttpArchiveMirrorTransport,
	createVerifiedArchivePageSource,
	decodeArchiveWireRequest,
	encodeArchiveWireRequest,
	encodeArchiveWireResponse,
} from "../packages/node/src/internal/archive-live-bridge.js";
import {
	AUTHOR_SV_V2_CAPABILITY_PREFIX,
	AUTHOR_SV_V2_DELTA_PREFIX,
	AUTHOR_SV_V2_PREFIX,
	buildAuthorSequenceVector,
	decodeAuthorSequenceVector,
	encodeAuthorSequenceVector,
	encodeAuthorSvDeltaBatch,
	frameAuthorSvDeltaBatches,
} from "../packages/node/src/internal/author-sequence-vector.js";
import { NodeRoomNetworkAdapter } from "../packages/node/src/room-network.js";
import { createNodeArchiveStorage } from "../packages/storage-node/src/archive.js";
import { createNodeRoomHeadAuthority } from "../packages/storage-node/src/room-head.js";
import { createNodeV3RoomStorageHost } from "../packages/storage-node/src/v3-room-host.js";

const TEXT_ENCODER = new TextEncoder();
const HISTORY_REQUEST_V1 = TEXT_ENCODER.encode("ts-drp-room-history-request-v1");
const EMPTY_ROOT_HEX = hex(EMPTY_MERKLE_ROOT);

const localDirs = new Set<string>();
const openArchives = new Set<ArchiveStorage>();
const openPorts = new Set<Readonly<{ close(): Promise<void> }>>();
const openNodes = new Set<DRPNetworkNode>();

afterEach(async () => {
	for (const port of [...openPorts]) {
		openPorts.delete(port);
		await port.close().catch(() => undefined);
	}
	for (const archive of [...openArchives]) {
		openArchives.delete(archive);
		await archive.close().catch(() => undefined);
	}
	for (const node of [...openNodes]) {
		openNodes.delete(node);
		await node.stop().catch(() => undefined);
	}
	expect(await closeFixtures(), "native admitted work and owners join").toEqual([]);
	for (const dir of [...localDirs]) {
		localDirs.delete(dir);
		rmSync(dir, { recursive: true, force: true });
	}
});

function startsWithBytes(bytes: Uint8Array, prefix: Uint8Array): boolean {
	if (bytes.byteLength < prefix.byteLength) return false;
	for (let i = 0; i < prefix.byteLength; i++) {
		if (bytes[i] !== prefix[i]) return false;
	}
	return true;
}

function makeTempDir(prefix: string): string {
	const dir = mkdtempSync(join(tmpdir(), prefix));
	localDirs.add(dir);
	return dir;
}

function blobDigestHex(bytes: Uint8Array): string {
	const res = digestBlob(bytes);
	if (!res.ok) throw new TypeError("invalid archive blob");
	return res.value;
}

function buildSignedV2ArchiveFixture(objectId: string, recordCount: number) {
	const { publicKey, privateKey } = generateKeyPairSync("ed25519");
	const spkiDer = publicKey.export({ format: "der", type: "spki" }) as Buffer;
	const author = hex(spkiDer.subarray(spkiDer.byteLength - 32));
	const anchor = hex(hashDomain("ts-drp/test-anchor/v3", encodeCanonical(objectId)));
	const records: ArchiveRecord[] = [];
	let prevDep = anchor;
	for (let i = 0; i < recordCount; i++) {
		const unsigned = Object.freeze({
			kind: "drp-vertex",
			protocolMajor: 3,
			objectId,
			epoch: 0,
			anchor,
			author,
			authorSequence: i,
			logicalTime: i + 1,
			dependencies: [prevDep],
			operation: { action: "chatMessage", id: `msg-${i}`, text: `hello columnar world #${i}` },
		});
		const exactCanonicalPreimageBytes = vertexCanonicalBytes(unsigned);
		const vertexDigest = hex(hashDomain("ts-drp/vertex/v3", exactCanonicalPreimageBytes));
		const detachedSignature = new Uint8Array(sign(null, exactCanonicalPreimageBytes, privateKey));
		records.push(
			Object.freeze({
				ordinal: i,
				vertexDigest,
				exactCanonicalPreimageBytes,
				detachedSignature,
			})
		);
		prevDep = vertexDigest;
	}
	const limits: ArchiveLimits = Object.freeze({
		maxSegmentBytes: 2 * 1024 * 1024,
		maxRecordsPerSegment: 10_000,
		chunkBytes: 128 * 1024,
		maxChunks: 128,
		maxSegments: 1000,
	});
	const segment = buildArchiveSegmentV2({
		objectId,
		epoch: 0,
		records,
		limits,
	});
	return { anchor, segment, limits, records };
}

function makeLoopbackNetworkPair(peerA: string, peerB: string, options?: Readonly<{ suppressGossip?: boolean }>) {
	const handlers = new Map<string, Array<(msg: Message) => void>>();
	const connectHandlers = new Map<string, Set<() => void>>();
	const disconnectHandlers = new Map<string, Set<(peerId: string) => void>>();
	const sentFrames: Array<{ from: string; to: string; message: Message }> = [];
	const connected = new Map<string, Set<string>>([
		[peerA, new Set([peerB])],
		[peerB, new Set([peerA])],
	]);
	const gossipTopics = new WeakMap<Message, string>();
	let suppressGossip = options?.suppressGossip === true;
	let suppressDirect = false;

	const makePeer = (self: string) => {
		const net = fakeNetwork(self, false);
		Reflect.set(net, "getAllPeers", () => [...(connected.get(self) ?? [])]);
		Reflect.set(net, "subscribeToMessageQueue", (handler: (msg: Message) => void) => {
			const list = handlers.get(self) ?? [];
			list.push(handler);
			handlers.set(self, list);
		});
		Reflect.set(net, "subscribeToPeerConnections", (handler: () => void) => {
			let set = connectHandlers.get(self);
			if (set === undefined) {
				set = new Set();
				connectHandlers.set(self, set);
			}
			set.add(handler);
			return () => set?.delete(handler);
		});
		Reflect.set(net, "subscribeToPeerDisconnects", (handler: (peerId: string) => void) => {
			let set = disconnectHandlers.get(self);
			if (set === undefined) {
				set = new Set();
				disconnectHandlers.set(self, set);
			}
			set.add(handler);
			return () => set?.delete(handler);
		});
		Reflect.set(net, "subscribeToGroupPeerChanges", () => () => undefined);
		Reflect.set(net, "gossipTopicFor", (message: Message) => gossipTopics.get(message));
		Reflect.set(net, "publishMessage", (topic: string, message: Message) => {
			if (suppressGossip) return Promise.resolve(true);
			for (const peer of connected.get(self) ?? []) {
				const delivered = Message.create({
					data: new Uint8Array(message.data),
					objectId: topic,
					sender: self,
					type: message.type,
				});
				gossipTopics.set(delivered, topic);
				queueMicrotask(() => {
					for (const h of handlers.get(peer) ?? []) h(delivered);
				});
			}
			return Promise.resolve(true);
		});
		Reflect.set(net, "sendMessage", (targetPeerId: string, message: Message) => {
			if (suppressDirect) return Promise.resolve();
			sentFrames.push({ from: self, to: targetPeerId, message });
			const delivered = Message.create({
				data: new Uint8Array(message.data),
				objectId: message.objectId,
				sender: self,
				type: message.type,
			});
			queueMicrotask(() => {
				for (const h of handlers.get(targetPeerId) ?? []) {
					h(delivered);
				}
			});

			return Promise.resolve();
		});
		return net;
	};

	return {
		netA: makePeer(peerA),
		netB: makePeer(peerB),
		sentFrames,
		setSuppressGossip(value: boolean) {
			suppressGossip = value;
		},
		setSuppressDirect(value: boolean) {
			suppressDirect = value;
		},
		fireConnect(peer: string) {
			for (const h of connectHandlers.get(peer) ?? []) h();
		},
	};
}

describe("Wave 2 Step B: 6 Cross-Boundary Live Wirings", () => {
	it("1 & 2 (Track 12a): SB4 issuedThrough cursor & warm finishing-capacity fallback stay active inside open sequence blocks", async () => {
		const dir = mkdtempSync(join(tmpdir(), "w2-lw-sb4-"));
		fixtureDirectories.add(dir);
		const fixture = await readinessHoldRoom({
			directory: dir,
			storageLayout: "room-database",
			writers: 1,
			parameters: { authorSequenceBlocks: 1 } as never,
			wrapApplication: (zone) => {
				const copy = { ...zone } as Record<string, unknown>;
				delete copy.writeBehindOperationActions;
				return Object.freeze(copy) as typeof zone;
			},
		});
		const creator = await fixture.open(0);
		const writer = await fixture.open(1);

		// Issue initial moves to allocate open sequence blocks [0, 64) on both Creator and Writer.
		for (let i = 0; i < 4; i++) {
			await creator.room.issue({
				action: "placeBlock",
				id: `c-open-${i}`,
				kind: "stone",
				x: i,
				y: 0,
			});
			await writer.room.issue({
				action: "placeBlock",
				id: `w-open-${i}`,
				kind: "wood",
				x: i,
				y: 1,
			});
		}

		// Deliver moves across peers while sequence blocks remain open (issuedThrough < lineage.next).
		await writer.receive(await fixture.publishedAfter(0, null), 0);
		await creator.receive(await fixture.publishedAfter(1, null), 1);

		// Confirm open sequence block state on Creator via reopen-read handle.
		const readHost = createNodeV3RoomStorageHost({
			directory: dir,
			storageLayout: "room-database",
			initialization: () => "reopen",
		});
		const inspectStore = await readHost.openIssuance("peer-0");
		let issuedBefore: number;
		try {
			const sb = durableIssuanceSequenceBlocksForStore(inspectStore);
			expect(sb).toBeDefined();
			const state = await requiredValue(sb).inspectSequenceBlockState({
				objectId: fixture.objectId,
				author: fixture.identities[0].author,
			});
			expect(state.issuedThrough).toBeLessThan(state.lineage.next);
			issuedBefore = state.issuedThrough;
		} finally {
			await inspectStore.close();
		}

		// Issue additional moves inside the SAME open sequence block and deliver to Writer;
		// verifies warm finishing-capacity fallback (`sequenceBlockIssuedThrough ?? next`) and
		// SB4 `issuedThrough` cursor advancement without caching unissued slots.
		await creator.room.issue({
			action: "placeBlock",
			id: "c-open-4",
			kind: "stone",
			x: 4,
			y: 0,
		});
		await writer.receive(await fixture.publishedAfter(0, null), 0);

		const inspectStore2 = await readHost.openIssuance("peer-0");
		try {
			const sb = durableIssuanceSequenceBlocksForStore(inspectStore2);
			const state2 = await requiredValue(sb).inspectSequenceBlockState({
				objectId: fixture.objectId,
				author: fixture.identities[0].author,
			});
			expect(state2.issuedThrough).toBeGreaterThan(issuedBefore);
			expect(state2.issuedThrough).toBeLessThan(state2.lineage.next);
		} finally {
			await inspectStore2.close();
		}

		expect(creator.room.projection().blocks.length).toBe(writer.room.projection().blocks.length);
		expect(creator.room.projection().blocks.length).toBe(9);
	});

	it("3 (Track 12b): readMode='content-only' propagates across page source, composite failover, P2P wire, HTTP mirror, and SQLite provider with 0 signature chunks transferred", async () => {
		const dir = makeTempDir("w2-lw-archive-");
		const objectId = "room:w2-content-only-live";
		const { anchor, segment, limits } = buildSignedV2ArchiveFixture(objectId, 40);
		const plan = inspectArchiveSegmentChunkPlan({
			exactCanonicalDescriptorBytes: segment.exactCanonicalDescriptorBytes,
			expectedSegmentDigest: segment.segmentDigest,
			limits,
		});
		expect(plan.schemaVersion).toBe(2);
		expect(plan.contentChunkDigests.length).toBeGreaterThan(0);
		expect(plan.signatureChunkDigests.length).toBeGreaterThan(0);
		const sigSet = new Set(plan.signatureChunkDigests);

		// Persist v2 segment into real Node SQLite ArchiveStorage.
		const storage = createNodeArchiveStorage({
			filename: join(dir, "archive.sqlite"),
			initialization: "create",
			objectId,
			pinnedGenesisAnchorDigest: anchor,
			capacity: {
				maxArtifactBytes: 2 * 1024 * 1024,
				maxTotalEncodedBytes: 16 * 1024 * 1024,
				maxArtifacts: 512,
				maxAppendArtifacts: 64,
				maxAppendEncodedBytes: 4 * 1024 * 1024,
				maxControlBytes: 65_536,
				maxReadPageEntries: 64,
				maxReadPageBytes: 256 * 1024,
				maxReadHandles: 8,
				maxQueuedCalls: 32,
			},
		});
		openArchives.add(storage);
		const accumulator = new CompactMerkleAccumulator();
		accumulator.append(segment.exactCanonicalIndexEntryBytes);
		const targetRoot = hex(accumulator.root());
		const statusBefore = await storage.inspect();
		const segmentRef: ArchiveArtifactRef = {
			kind: "segment",
			digest: segment.segmentDigest,
			byteLength: segment.exactCanonicalDescriptorBytes.byteLength,
		};
		const indexEntryRef: ArchiveArtifactRef = {
			kind: "index-entry",
			digest: blobDigestHex(segment.exactCanonicalIndexEntryBytes),
			byteLength: segment.exactCanonicalIndexEntryBytes.byteLength,
		};
		const allArtifacts: Array<{ ref: ArchiveArtifactRef; bytes: Uint8Array }> = [
			{ ref: segmentRef, bytes: segment.exactCanonicalDescriptorBytes },
			{ ref: indexEntryRef, bytes: segment.exactCanonicalIndexEntryBytes },
			...segment.chunks.map((ch) => ({
				ref: {
					kind: "chunk" as const,
					digest: ch.digest,
					byteLength: ch.bytes.byteLength,
					startOrdinal: segment.startOrdinal,
					chunkIndex: ch.index,
				},
				bytes: ch.bytes,
			})),
		];
		const declaration: ArchiveAppendDeclaration = {
			objectId,
			pinnedGenesisAnchorDigest: anchor,
			sourceEpoch: 0,
			sourceAnchorDigest: anchor,
			sourceCloseSetRoot: hex(hashDomain("ts-drp/test-close-root/v3", encodeCanonical(objectId))),
			expected: statusBefore.position,
			targetRoot,
			artifacts: allArtifacts.map((a) => a.ref),
			indexEntries: [indexEntryRef],
		};
		const began = await storage.beginAppend(declaration);
		for (const artifact of allArtifacts) {
			await storage.writeArtifact({
				intentDigest: began.intentDigest,
				ref: artifact.ref,
				bytes: artifact.bytes,
			});
		}
		await storage.prepareAppend(began.intentDigest);
		const committed = await storage.commitPreparedAppend({
			intentDigest: began.intentDigest,
			expected: statusBefore.position,
		});
		expect(committed.root).toBe(targetRoot);
		const inspected = await storage.inspect();

		// Spy on storage.acquireRead().lookupArtifact() to record every artifact digest read from SQLite.
		const readDigests: string[] = [];
		const spiedStore: ArchiveStorage = Object.freeze({
			...storage,
			async acquireRead(position) {
				const reader = await storage.acquireRead(position);
				return Object.freeze({
					...reader,
					async lookupArtifact(digest: string) {
						const ref = await reader.lookupArtifact(digest);
						readDigests.push(digest);
						return ref;
					},
				});
			},
		});

		const storageProvider = createArchiveStorageSegmentProvider({
			store: spiedStore,
			objectId,
			readEpoch: () => 0,
			limits,
		});

		// (a) Composite transport with a tampered content-only source first -> fails over cleanly to honest SQLite provider
		//     and reads 0 signature chunks!
		const tamperedSource: ArchiveSegmentTransport = {
			getManifest: () => storageProvider.getManifest({ objectId }),
			async getSegment(req: ArchiveSegmentFetchRequest) {
				const genuine = await storageProvider.getSegment(req);
				if (genuine.status !== "ok") return genuine;
				const badChunks = new Map(genuine.chunks);
				const firstKey = badChunks.keys().next().value as string;
				const badBytes = new Uint8Array(requiredValue(badChunks.get(firstKey)));
				badBytes[0] = (badBytes[0] ^ 0xff) & 0xff;
				badChunks.set(firstKey, badBytes);
				return Object.freeze({ ...genuine, chunks: badChunks });
			},
		};

		const composite = createCompositeArchiveSegmentTransport({
			sources: [tamperedSource, storageProvider],
			limits,
		});
		const pageSource = createVerifiedArchivePageSource(composite);
		const pin = Object.freeze({
			objectId,
			epoch: 0,
			archiveIndexRoot: inspected.position.root,
			archiveIndexSize: inspected.position.size,
			lastArchivedOrdinal: inspected.position.lastOrdinal,
		});

		readDigests.length = 0;
		const contentPage: VerifiedArchiveContentPageResult = await fetchVerifiedArchiveContentPage({
			pin,
			leafIndex: 0,
			source: pageSource,
			limits,
		});
		expect(contentPage.ok).toBe(true);
		if (contentPage.ok) {
			expect(contentPage.page.schemaVersion).toBe(2);
			expect(contentPage.page.records.length).toBe(40);
		}
		expect(composite.telemetry().rejectedTamperedSources).toBe(1);
		expect(composite.telemetry().failovers).toBe(1);
		expect(readDigests.some((d) => sigSet.has(d))).toBe(false);

		// (b) P2P wire propagation through NodeRoomNetworkAdapter (`readMode: "content-only"`).
		readDigests.length = 0;
		const wireReqBytes = encodeArchiveWireRequest({
			kind: "segment",
			requestId: "0123456789abcdef",
			objectId,
			archiveRootDigest: pin.archiveIndexRoot,
			archiveIndexSize: pin.archiveIndexSize,
			leafIndex: 0,
			readMode: "content-only",
		});
		const decodedWireReq = decodeArchiveWireRequest(
			wireReqBytes.subarray("ts-drp-room-archive-request-v1\u0000".length)
		);
		expect(decodedWireReq?.kind).toBe("segment");
		if (decodedWireReq?.kind === "segment") {
			expect(decodedWireReq.readMode).toBe("content-only");
		}

		const pair = makeLoopbackNetworkPair("peer-server", "peer-client");
		const serverAdapter = new NodeRoomNetworkAdapter(pair.netA, new NodeEphemeralAdapter(pair.netA));
		const clientAdapter = new NodeRoomNetworkAdapter(pair.netB, new NodeEphemeralAdapter(pair.netB));
		pair.netA.subscribeToMessageQueue((msg) => {
			if (!isDirectSyncIngress(msg)) serverAdapter.route(msg as Message);
		});
		pair.netB.subscribeToMessageQueue((msg) => {
			if (!isDirectSyncIngress(msg)) clientAdapter.route(msg as Message);
		});
		const serverPort = serverAdapter.open(
			objectId,
			undefined,
			() => Promise.resolve(),
			() => undefined
		);
		const clientPort = clientAdapter.open(
			objectId,
			"peer-server",
			() => Promise.resolve(),
			() => undefined
		);
		openPorts.add(serverPort);
		openPorts.add(clientPort);
		serverPort.setArchiveSegmentHandler?.(storageProvider);

		const p2pContentRes = await requiredValue(clientPort.requestArchiveSegment).call(clientPort, "peer-server", {
			archiveRootDigest: pin.archiveIndexRoot,
			archiveIndexSize: pin.archiveIndexSize,
			leafIndex: 0,
			readMode: "content-only",
		});
		expect(p2pContentRes.status).toBe("ok");
		if (p2pContentRes.status === "ok") {
			expect(p2pContentRes.chunks.size).toBe(plan.contentChunkDigests.length);
			for (const sigDigest of plan.signatureChunkDigests) {
				expect(p2pContentRes.chunks.has(sigDigest)).toBe(false);
			}
		}
		expect(readDigests.some((d) => sigSet.has(d))).toBe(false);

		// (c) HTTP mirror transport passes `readMode=content-only` query param, while full audit omits it and verifies all signatures!
		const observedUrls: string[] = [];
		const httpMirror = createHttpArchiveMirrorTransport({
			baseUrl: "https://mirror.example.test",
			fetch: (async (url: string | URL) => {
				const urlStr = String(url);
				observedUrls.push(urlStr);
				const parsed = new URL(urlStr);
				const readModeParam = parsed.searchParams.get("readMode");
				const result = await storageProvider.getSegment({
					objectId: requiredValue(parsed.searchParams.get("objectId")),
					archiveRootDigest: requiredValue(parsed.searchParams.get("root")),
					archiveIndexSize: Number(parsed.searchParams.get("size")),
					leafIndex: Number(parsed.searchParams.get("leaf")),
					...(readModeParam === "content-only" ? { readMode: "content-only" as const } : {}),
				});
				const framed = encodeArchiveWireResponse({
					kind: "segment",
					requestId: "abcdef0123456789",
					result,
				});
				return new Response(framed.subarray(ARCHIVE_WIRE_RESPONSE_PREFIX.byteLength), { status: 200 });
			}) as typeof globalThis.fetch,
		});

		readDigests.length = 0;
		const httpContentPage = await fetchVerifiedArchiveContentPage({
			pin,
			leafIndex: 0,
			source: createVerifiedArchivePageSource(httpMirror),
			limits,
		});
		expect(httpContentPage.ok).toBe(true);
		expect(observedUrls[0]).toContain("readMode=content-only");
		expect(readDigests.some((d) => sigSet.has(d))).toBe(false);

		// Full audit mode fetches signatureChunk and passes full verification!
		const httpFullPage = await fetchVerifiedArchivePage({
			pin,
			leafIndex: 0,
			source: createVerifiedArchivePageSource(httpMirror),
			limits,
		});
		expect(httpFullPage.ok).toBe(true);
		expect(observedUrls[1]).not.toContain("readMode=content-only");
		expect(readDigests.some((d) => sigSet.has(d))).toBe(true);
	});

	it("4 (Track 12c): live v3-room binds SV v2 automatically with v2 peers over real SQLite live journals and falls back cleanly for v1 peers", async () => {
		const dir = mkdtempSync(join(tmpdir(), "w2-lw-sv2-live-"));
		fixtureDirectories.add(dir);
		const fixture = await readinessHoldRoom({
			directory: dir,
			storageLayout: "room-database",
			writers: 1,
		});

		// Wire two real NodeRoomNetworkAdapters over loopback with disconnect scoping (#summaryPeersScoped === true),
		// suppressing live gossip so convergence MUST happen via negotiated binary SV v2 + windowed delta batches!
		const pair = makeLoopbackNetworkPair("peer-creator", "peer-writer", { suppressGossip: true });
		const creatorAdapter = new NodeRoomNetworkAdapter(pair.netA, new NodeEphemeralAdapter(pair.netA));
		const writerAdapter = new NodeRoomNetworkAdapter(pair.netB, new NodeEphemeralAdapter(pair.netB));
		pair.netA.subscribeToMessageQueue((msg) => {
			if (!isDirectSyncIngress(msg)) creatorAdapter.route(msg as Message);
		});
		pair.netB.subscribeToMessageQueue((msg) => {
			if (!isDirectSyncIngress(msg)) writerAdapter.route(msg as Message);
		});

		const storageHost = createNodeV3RoomStorageHost({
			directory: dir,
			storageLayout: "room-database",
			initialization: () => "create",
		});
		const creatorFloor = createNodeRoomHeadAuthority({
			filename: join(dir, "live-sv2-creator-floor.sqlite"),
			initialization: { kind: "create" },
		});
		const writerFloor = createNodeRoomHeadAuthority({
			filename: join(dir, "live-sv2-writer-floor.sqlite"),
			initialization: { kind: "create" },
		});
		heads.add(creatorFloor);
		heads.add(writerFloor);

		const creatorId = fixture.identities[0];
		const writerId = fixture.identities[1];
		const creatorRoom = await createV3RoomSession({
			application: fixture.application,
			storageHost,
			author: creatorId.author,
			creatorFinalitySigner: (await createRecoverableFinalitySigner({ seed: creatorId.seed })).signer,
			creatorInvite: fixture.invite,
			databaseName: "sv2-creator",
			issuanceDatabaseName: "sv2-creator",
			migrationDatabaseNamespace: "sv2-creator",
			initialLogicalTime: 3,
			objectId: fixture.objectId,
			onAcceptedVertex: () => undefined,
			onProjection: () => undefined,
			publicKeyBytes: ed25519.getPublicKey(creatorId.seed),
			roomHeadAuthority: creatorFloor,
			signRegisteredVertexDigest: (digest) => Promise.resolve(ed25519.sign(digest, creatorId.seed)),
			openTransport: (objectId) =>
				creatorAdapter.open(
					objectId,
					undefined,
					() => Promise.resolve(),
					() => undefined
				),
		});
		rooms.add(creatorRoom);
		await waitForV3RoomStartupForDiagnostics(creatorRoom);

		const writerRoom = await createV3RoomSession({
			application: fixture.application,
			storageHost,
			author: writerId.author,
			creatorInvite: fixture.invite,
			databaseName: "sv2-writer",
			issuanceDatabaseName: "sv2-writer",
			migrationDatabaseNamespace: "sv2-writer",
			initialLogicalTime: 3,
			objectId: fixture.objectId,
			onAcceptedVertex: () => undefined,
			onProjection: () => undefined,
			publicKeyBytes: ed25519.getPublicKey(writerId.seed),
			roomHeadAuthority: writerFloor,
			signRegisteredVertexDigest: (digest) => Promise.resolve(ed25519.sign(digest, writerId.seed)),
			openTransport: (objectId) =>
				writerAdapter.open(
					objectId,
					"peer-creator",
					() => Promise.resolve(),
					() => undefined
				),
		});
		rooms.add(writerRoom);
		await waitForV3RoomStartupForDiagnostics(writerRoom);

		// Verify live v3-room automatically exchanged SV v2 capability advertisements!
		await new Promise((r) => setTimeout(r, 30));
		expect(pair.sentFrames.some((f) => startsWithBytes(f.message.data, AUTHOR_SV_V2_CAPABILITY_PREFIX))).toBe(true);

		// Commit 8 moves on Creator while live gossip & direct sync are paused (simulating offline gap).
		pair.setSuppressDirect(true);
		for (let i = 0; i < 8; i++) {
			await creatorRoom.issue({
				action: "placeBlock",
				id: `live-sv2-blk-${i}`,
				kind: "stone",
				x: i,
				y: 2,
			});
		}
		expect(creatorRoom.projection().blocks.length).toBe(8);
		expect(writerRoom.projection().blocks.length).toBe(0);

		// Re-enable direct delivery and fire peer-reconnect on Writer -> triggers live v3-room SV v2 request + async live-journal delta batch!
		pair.setSuppressDirect(false);
		const frameCountBefore = pair.sentFrames.length;
		pair.fireConnect("peer-writer");

		const deadline = Date.now() + 5_000;
		while (Date.now() < deadline && writerRoom.projection().blocks.length < 8) {
			await new Promise((r) => setTimeout(r, 25));
		}

		const syncFrames = pair.sentFrames.slice(frameCountBefore);
		expect(syncFrames.some((f) => startsWithBytes(f.message.data, AUTHOR_SV_V2_PREFIX))).toBe(true);
		expect(syncFrames.some((f) => startsWithBytes(f.message.data, AUTHOR_SV_V2_DELTA_PREFIX))).toBe(true);
		expect(writerRoom.projection().blocks.length).toBe(8);

		// Verify seamless v1 fallback: a plain v1 HISTORY_REQUEST sent to live Creator still receives exact v1 envelopes!
		const svFrame = requiredValue(syncFrames.find((f) => startsWithBytes(f.message.data, AUTHOR_SV_V2_PREFIX)));
		const framesBeforeV1 = pair.sentFrames.length;
		await pair.netB.sendMessage(
			"peer-creator",
			Message.create({
				data: HISTORY_REQUEST_V1,
				objectId: svFrame.message.objectId,
				sender: "peer-writer",
				type: MessageType.MESSAGE_TYPE_CUSTOM,
			})
		);
		const v1Deadline = Date.now() + 3_000;
		while (
			Date.now() < v1Deadline &&
			!pair.sentFrames
				.slice(framesBeforeV1)
				.some((f) => f.from === "peer-creator" && f.message.type === MessageType.MESSAGE_TYPE_V3_ENVELOPE)
		) {
			await new Promise((r) => setTimeout(r, 25));
		}
		expect(
			pair.sentFrames
				.slice(framesBeforeV1)
				.some((f) => f.from === "peer-creator" && f.message.type === MessageType.MESSAGE_TYPE_V3_ENVELOPE)
		).toBe(true);
	});

	it("5 (Track 12c): DRPNetworkNode opt-in bloom_sync negotiates /drp/message/1.1.0/bloom-sync for >32 heads and keeps default v1 unchanged when omitted", async () => {
		const nodeA = new DRPNetworkNode({
			bootstrap_peers: [],
			listen_addresses: ["/ip4/127.0.0.1/tcp/0/ws"],
			bloom_sync: true,
			log_config: { level: "silent" },
		});
		const nodeB = new DRPNetworkNode({
			bootstrap_peers: [],
			listen_addresses: ["/ip4/127.0.0.1/tcp/0/ws"],
			bloom_sync: true,
			log_config: { level: "silent" },
		});
		const nodeDefault = new DRPNetworkNode({
			bootstrap_peers: [],
			listen_addresses: ["/ip4/127.0.0.1/tcp/0/ws"],
			log_config: { level: "silent" },
		});
		openNodes.add(nodeA);
		openNodes.add(nodeB);
		openNodes.add(nodeDefault);

		await nodeA.start();
		await nodeB.start();
		await nodeDefault.start();

		const receivedB: Array<{ mode: string; protocol: string; data: Uint8Array }> = [];
		nodeB.subscribeToMessageQueue((item) => {
			if (isDirectSyncIngress(item)) {
				receivedB.push({ mode: item.mode, protocol: item.protocol, data: new Uint8Array(item.message.data) });
				item.completion.claim(Promise.resolve());
			}
		});
		const receivedDefault: Array<{ mode: string; protocol: string }> = [];
		nodeDefault.subscribeToMessageQueue((item) => {
			if (isDirectSyncIngress(item)) {
				receivedDefault.push({ mode: item.mode, protocol: item.protocol });
				item.completion.claim(Promise.resolve());
			}
		});

		const bAddr = nodeB.getMultiaddrs()?.[0]?.toString();
		const defaultAddr = nodeDefault.getMultiaddrs()?.[0]?.toString();
		expect(bAddr).toBeDefined();
		expect(defaultAddr).toBeDefined();

		await nodeA.connect([bAddr]);
		await nodeA.connect([defaultAddr]);

		// Wait for libp2p Identify protocol exchange to record peer protocols.
		const deadline = Date.now() + 5_000;
		while (Date.now() < deadline && !nodeA.peerAdvertisesProtocol(nodeB.peerId, DRP_BLOOM_SYNC_PROTOCOL)) {
			await new Promise((r) => setTimeout(r, 25));
		}
		expect(nodeA.peerAdvertisesProtocol(nodeB.peerId, DRP_BLOOM_SYNC_PROTOCOL)).toBe(true);
		expect(nodeA.peerAdvertisesProtocol(nodeDefault.peerId, DRP_BLOOM_SYNC_PROTOCOL)).toBe(false);

		// (a) >32 heads to bloom_sync:true peer selects /drp/message/1.1.0/bloom-sync!
		const heads64 = Array.from({ length: 64 }, (_, i) => hex(hashDomain("ts-drp/head/v1", encodeCanonical(i))));
		const salt = new Uint8Array(SYNC_BLOOM_SALT_BYTES).fill(7);
		let selectedWide: string | undefined;
		await nodeA.sendSyncMessage(
			nodeB.peerId,
			(selection) => {
				selectedWide = selection.protocol;
				const filter = createSaltedHeadBloomFilter(heads64, { salt });
				return Message.create({
					objectId: "room:bloom-node-test",
					sender: nodeA.peerId,
					type: MessageType.MESSAGE_TYPE_SYNC,
					data: encodeBloomSyncRequest(filter),
				});
			},
			{ headCount: heads64.length }
		);
		expect(selectedWide).toBe(DRP_BLOOM_SYNC_PROTOCOL);
		expect(receivedB.length).toBe(1);
		expect(receivedB[0]?.mode).toBe("bloom-sync");
		expect(receivedB[0]?.protocol).toBe(DRP_BLOOM_SYNC_PROTOCOL);
		const decodedFilter = decodeBloomSyncRequest(receivedB[0].data);
		expect(decodedFilter.itemCount).toBe(64);

		// (b) <=32 heads to bloom_sync:true peer stays on heads-chunk!
		let selectedSmall: string | undefined;
		await nodeA.sendSyncMessage(
			nodeB.peerId,
			(selection) => {
				selectedSmall = selection.protocol;
				return Message.create({
					objectId: "room:bloom-node-test",
					sender: nodeA.peerId,
					type: MessageType.MESSAGE_TYPE_SYNC,
					data: Sync.encode(Sync.create({ heads: heads64.slice(0, 8) })).finish(),
				});
			},
			{ headCount: 8 }
		);
		expect(selectedSmall).toBe(DRP_HEADS_CHUNK_PROTOCOL);

		// (c) >32 heads to default (non-bloom-sync) peer keeps default v1 heads-chunk unchanged!
		let selectedDefault: string | undefined;
		await nodeA.sendSyncMessage(
			nodeDefault.peerId,
			(selection) => {
				selectedDefault = selection.protocol;
				return Message.create({
					objectId: "room:bloom-node-test",
					sender: nodeA.peerId,
					type: MessageType.MESSAGE_TYPE_SYNC,
					data: Sync.encode(Sync.create({ heads: heads64.slice(0, 16) })).finish(),
				});
			},
			{ headCount: heads64.length }
		);
		expect(selectedDefault).toBe(DRP_HEADS_CHUNK_PROTOCOL);
		expect(receivedDefault[0]?.mode).toBe("heads-chunk");
		expect(DRP_SYNC_PROTOCOLS).toEqual([DRP_HEADS_CHUNK_PROTOCOL, DRP_MESSAGE_PROTOCOL]);
	});

	it("6 (Track 12c): @ts-drp/compaction root exports RLE availability bitmap codec and constants alongside ArchiveMirrorProbeResponse", () => {
		expect(RLE_AVAILABILITY_BITMAP_VERSION).toBe(1);
		expect(MAX_RLE_AVAILABILITY_SEGMENTS).toBe(1_000_000);
		expect(MAX_RLE_AVAILABILITY_BITMAP_BYTES).toBe(65_536);

		const all10k = Array.from({ length: 10_000 }, (_, i) => i);
		const encoded = encodeRleAvailabilityBitmap(10_000, all10k);
		expect(encoded.byteLength).toBe(5);

		const probe: ArchiveMirrorProbeResponse = {
			availableLeafIndices: [],
			availabilityBitmapRle: encoded,
		};
		const decoded: DecodedRleAvailabilityBitmap = decodeRleAvailabilityBitmap(
			requiredValue(probe.availabilityBitmapRle),
			{
				maxSegments: 10_000,
			}
		);
		expect(decoded.availableCount).toBe(10_000);
		expect(decoded.has(0)).toBe(true);
		expect(decoded.has(9_999)).toBe(true);
		expect(decoded.has(10_000)).toBe(false);
		expect(() => decodeRleAvailabilityBitmap(encoded, { maxSegments: 5_000 })).toThrow();
	});

	it("7 (Codex Pass 1 regressions): exact columnar op-width lower bound packs metadata-heavy vertices into 1 segment & content-only honors >1024-chunk limits", async () => {
		// (a) Metadata-heavy vertices (600-char objectId + 12 dependencies each -> >1.4 KiB raw preimage,
		//     tiny ~35 B operation) MUST pack into 1 v2 segment when maxSegments === 1 and
		//     maxSegmentBytes < sum(preimageLen - 320) yet > actual columnar+signature bytes!
		const longObjectId = `room:${"x".repeat(600)}`;
		const { publicKey, privateKey } = generateKeyPairSync("ed25519");
		const spkiDer = publicKey.export({ format: "der", type: "spki" }) as Buffer;
		const author = hex(spkiDer.subarray(spkiDer.byteLength - 32));
		const anchorPreimage = encodeCanonical({
			kind: "drp-epoch-anchor",
			protocolMajor: 3,
			objectId: longObjectId,
			epoch: 0,
			aclDigest: hex(hashDomain("ts-drp/test-acl/v3", encodeCanonical(author))),
			archiveIndexRoot: EMPTY_ROOT_HEX,
			blueprintDigest: "11".repeat(32),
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
		const anchorDigest = hex(hashDomain("ts-drp/epoch-anchor/v3", anchorPreimage));
		const vertices = new Map<string, EpochVertex>([
			[
				anchorDigest,
				{
					kind: "drp-epoch-anchor",
					objectId: longObjectId,
					epoch: 0,
					hash: anchorDigest,
					dependencies: [],
				},
			],
		]);
		const sourceRecords: ClosedArchiveSourceRecord[] = [];
		const preimageLengths = new Map<string, number>();
		// Build valid strict-antichain multi-parent DAG: 12 concurrent siblings off anchor, then 12-parent merge, then 7 more siblings/merges.
		let joinTip = anchorDigest;
		let siblings: string[] = [];
		let totalRawMinus320 = 0;

		for (let i = 0; i < 20; i++) {
			const isMerge = i === 12 || i === 19;
			const deps = isMerge ? [...siblings].sort() : [joinTip];
			const operation = { action: "t", n: i };
			const exactCanonicalPreimageBytes = vertexCanonicalBytes({
				kind: "drp-vertex",
				protocolMajor: 3,
				objectId: longObjectId,
				epoch: 0,
				anchor: anchorDigest,
				author,
				authorSequence: i,
				logicalTime: i + 1,
				dependencies: deps,
				operation,
			});
			const vertexDigest = hex(hashDomain("ts-drp/vertex/v3", exactCanonicalPreimageBytes));
			const detachedSignature = new Uint8Array(sign(null, exactCanonicalPreimageBytes, privateKey));
			totalRawMinus320 += Math.max(1, exactCanonicalPreimageBytes.byteLength - 320);
			vertices.set(vertexDigest, {
				kind: "drp-vertex",
				objectId: longObjectId,
				epoch: 0,
				anchor: anchorDigest,
				dependencies: deps,
				hash: vertexDigest,
				operation,
			});
			sourceRecords.push(Object.freeze({ vertexDigest, exactCanonicalPreimageBytes, detachedSignature }));
			preimageLengths.set(vertexDigest, exactCanonicalPreimageBytes.byteLength);
			if (isMerge) {
				joinTip = vertexDigest;
				siblings = [];
			} else {
				siblings.push(vertexDigest);
			}
		}
		// Raw (preimage - 320) sum is >11 KiB, while actual columnar+sig size is ~2 KiB!
		expect(totalRawMinus320).toBeGreaterThan(10_000);
		const tightLimits: ArchiveLimits = Object.freeze({
			maxSegmentBytes: 6_000,
			maxRecordsPerSegment: 100,
			chunkBytes: 6_000,
			maxChunks: 16,
			maxSegments: 1,
		});
		const packed = await produceClosedEpochArchive({
			close: {
				exactCanonicalEpochAnchorPreimageBytes: anchorPreimage,
				vertices,
				frontier: [joinTip],
				authenticatedCanonicalPreimageByteLengths: preimageLengths,
				maxEpochBytes: 256 * 1024,
				maxEpochVertices: 100,
				previousHistorySnapshot: new CompactMerkleAccumulator().snapshot(),
			},
			sourceRecords,
			limits: tightLimits,
			schemaVersion: 2,
		});
		expect(packed.segments.length).toBe(1);

		// (b) Content-only read honors >1,024 small chunks when provider uses configured limits OR default plan limits!
		const objectId = "room:w2-many-chunks";
		const { records } = buildSignedV2ArchiveFixture(objectId, 200);
		const manyChunkLimits: ArchiveLimits = Object.freeze({
			maxSegmentBytes: 256 * 1024,
			maxRecordsPerSegment: 1_000,
			chunkBytes: 12,
			maxChunks: 2_000,
			maxSegments: 10,
		});
		const manyChunkSeg = buildArchiveSegmentV2({
			objectId,
			epoch: 0,
			records,
			limits: manyChunkLimits,
		});
		expect(manyChunkSeg.chunks.length).toBeGreaterThan(1_024);

		const acc = new CompactMerkleAccumulator();
		acc.append(manyChunkSeg.exactCanonicalIndexEntryBytes);
		const targetRoot = hex(acc.root());
		const artifactBytes = new Map<string, Uint8Array>([
			[manyChunkSeg.segmentDigest, manyChunkSeg.exactCanonicalDescriptorBytes],
			...manyChunkSeg.chunks.map((ch) => [ch.digest, ch.bytes] as const),
		]);
		const inMemoryStore = {
			inspect: () =>
				Promise.resolve({
					position: {
						root: targetRoot,
						size: 1,
						lastOrdinal: records.length - 1,
						revision: 1,
					},
				}),
			acquireRead: () =>
				Promise.resolve({
					readIndexPage: () =>
						Promise.resolve([
							{
								leafIndex: 0,
								exactCanonicalEntryBytes: manyChunkSeg.exactCanonicalIndexEntryBytes,
								proof: { leafIndex: 0, treeSize: 1, auditPath: [] },
							},
						]),
					lookupArtifact: (digest: string) =>
						Promise.resolve({
							kind: digest === manyChunkSeg.segmentDigest ? "segment" : "chunk",
							digest,
							byteLength: requiredValue(artifactBytes.get(digest)).byteLength,
						}),
					readArtifact: (ref: ArchiveArtifactRef) => Promise.resolve(requiredValue(artifactBytes.get(ref.digest))),
					check: () => Promise.resolve(undefined),
					release: () => Promise.resolve(undefined),
				}),
		} as unknown as ArchiveStorage;

		const plan = inspectArchiveSegmentChunkPlan({
			exactCanonicalDescriptorBytes: manyChunkSeg.exactCanonicalDescriptorBytes,
			expectedSegmentDigest: manyChunkSeg.segmentDigest,
			limits: manyChunkLimits,
		});
		for (const limits of [manyChunkLimits, undefined] as const) {
			const provider = createArchiveStorageSegmentProvider({
				store: inMemoryStore,
				objectId,
				readEpoch: () => 0,
				...(limits === undefined ? {} : { limits }),
			});
			const fetched = await provider.getSegment({
				objectId,
				archiveRootDigest: targetRoot,
				archiveIndexSize: 1,
				leafIndex: 0,
				readMode: "content-only",
			});
			expect(fetched.status).toBe("ok");
			if (fetched.status === "ok") {
				expect(fetched.chunks.size).toBe(plan.contentChunkDigests.length);
				for (const sigDigest of plan.signatureChunkDigests) {
					expect(fetched.chunks.has(sigDigest)).toBe(false);
				}
			}
		}
	});

	it("8 (Codex Pass 3 regressions): Bloom sync excludes >SYNC_BLOOM_MAX_ITEMS frontiers & content pager isolates cached preimage bytes from caller/extractor mutation", async () => {
		// (a) Oversized >4,096-head frontiers fall back cleanly to exact DRP_SYNC_PROTOCOLS.
		expect(selectSyncProtocolsForHeads(SYNC_BLOOM_MAX_ITEMS, true)).toEqual(DRP_BLOOM_SYNC_PROTOCOLS);
		expect(selectSyncProtocolsForHeads(SYNC_BLOOM_MAX_ITEMS + 1, true)).toEqual(DRP_SYNC_PROTOCOLS);

		// (b) Content pager isolates cached preimage bytes against both caller mutation and extractor mutation.
		const dir = makeTempDir("w2-lw-cache-iso-");
		const objectId = "room:w2-cache-isolation";
		const { anchor, segment, limits, records } = buildSignedV2ArchiveFixture(objectId, 8);
		const storage = createNodeArchiveStorage({
			filename: join(dir, "cache-iso.sqlite"),
			initialization: "create",
			objectId,
			pinnedGenesisAnchorDigest: anchor,
			capacity: {
				maxArtifactBytes: 2 * 1024 * 1024,
				maxTotalEncodedBytes: 16 * 1024 * 1024,
				maxArtifacts: 256,
				maxAppendArtifacts: 64,
				maxAppendEncodedBytes: 4 * 1024 * 1024,
				maxControlBytes: 65_536,
				maxReadPageEntries: 64,
				maxReadPageBytes: 256 * 1024,
				maxReadHandles: 8,
				maxQueuedCalls: 32,
			},
		});
		openArchives.add(storage);
		const acc = new CompactMerkleAccumulator();
		acc.append(segment.exactCanonicalIndexEntryBytes);
		const targetRoot = hex(acc.root());
		const before = await storage.inspect();
		const segRef: ArchiveArtifactRef = {
			kind: "segment",
			digest: segment.segmentDigest,
			byteLength: segment.exactCanonicalDescriptorBytes.byteLength,
		};
		const idxRef: ArchiveArtifactRef = {
			kind: "index-entry",
			digest: blobDigestHex(segment.exactCanonicalIndexEntryBytes),
			byteLength: segment.exactCanonicalIndexEntryBytes.byteLength,
		};
		const artifacts: Array<{ ref: ArchiveArtifactRef; bytes: Uint8Array }> = [
			{ ref: segRef, bytes: segment.exactCanonicalDescriptorBytes },
			{ ref: idxRef, bytes: segment.exactCanonicalIndexEntryBytes },
			...segment.chunks.map((ch) => ({
				ref: {
					kind: "chunk" as const,
					digest: ch.digest,
					byteLength: ch.bytes.byteLength,
					startOrdinal: segment.startOrdinal,
					chunkIndex: ch.index,
				},
				bytes: ch.bytes,
			})),
		];
		const began = await storage.beginAppend({
			objectId,
			pinnedGenesisAnchorDigest: anchor,
			sourceEpoch: 0,
			sourceAnchorDigest: anchor,
			sourceCloseSetRoot: hex(hashDomain("ts-drp/test-close-root/v3", encodeCanonical(objectId))),
			expected: before.position,
			targetRoot,
			artifacts: artifacts.map((a) => a.ref),
			indexEntries: [idxRef],
		});
		for (const artifact of artifacts) {
			await storage.writeArtifact({ intentDigest: began.intentDigest, ref: artifact.ref, bytes: artifact.bytes });
		}
		await storage.prepareAppend(began.intentDigest);
		await storage.commitPreparedAppend({ intentDigest: began.intentDigest, expected: before.position });

		const provider = createArchiveStorageSegmentProvider({ store: storage, objectId, readEpoch: () => 0, limits });
		const pager = createVerifiedArchiveContentPager<number>({
			objectId,
			source: createVerifiedArchivePageSource(provider),
			limits,
			maxCachePages: 4,
			extract: (record) => {
				const firstByte = record.exactCanonicalPreimageBytes[0];
				// Adversarial extractor tries to mutate the passed preimage in-place!
				record.exactCanonicalPreimageBytes[0] = (firstByte ^ 0xaa) & 0xff;
				return { key: record.vertexDigest, value: firstByte };
			},
		});
		const pinRes = pager.bootstrap({
			objectId,
			epoch: 0,
			archiveIndexRoot: targetRoot,
			archiveIndexSize: 1,
			lastArchivedOrdinal: records.length - 1,
		});
		expect(pinRes.ok).toBe(true);

		const originalFirstByte = records[0].exactCanonicalPreimageBytes[0];
		const first = await pager.getPage(0);
		expect(first.ok).toBe(true);
		if (!first.ok) return;
		expect(first.fromCache).toBe(false);
		expect(first.page.records[0].exactCanonicalPreimageBytes[0]).toBe(originalFirstByte);
		expect(first.items[0].value).toBe(originalFirstByte);

		// Adversarial caller mutates returned page preimage in-place!
		first.page.records[0].exactCanonicalPreimageBytes[0] = (originalFirstByte ^ 0xff) & 0xff;

		const second = await pager.getPage(0);
		expect(second.ok).toBe(true);
		if (!second.ok) return;
		expect(second.fromCache).toBe(true);
		expect(second.page.records[0].exactCanonicalPreimageBytes[0]).toBe(originalFirstByte);
		expect(second.items[0].value).toBe(originalFirstByte);
	});

	it("9 (Codex Pass 7 regressions): SV v2 delta sends enforce acknowledged backpressure, originating-epoch abort + release, and receiver <=8 paced unpacking", async () => {
		const objectId = "room-w2-codex-pass7-sv-pacing";
		const anchor = "b".repeat(64);
		const peerA = "peer-sender-p7";
		const peerB = "peer-receiver-p7";

		const sentMeta: Array<{ acknowledged?: boolean; abortedDuringSend: boolean }> = [];
		const epochController = new AbortController();
		let releaseCount = 0;
		let firstBatchStarted!: () => void;
		const firstBatchStartedPromise = new Promise<void>((resolve) => {
			firstBatchStarted = resolve;
		});

		let controlId = "";
		const baseSenderNet = fakeNetwork(peerA, false);
		Reflect.deleteProperty(baseSenderNet, "claimIngressEvidence");
		const origSenderSubscribe = baseSenderNet.subscribe.bind(baseSenderNet);
		Reflect.set(baseSenderNet, "getAllPeers", () => [peerB]);
		Reflect.set(baseSenderNet, "subscribeToPeerDisconnects", () => () => undefined);
		Reflect.set(baseSenderNet, "subscribe", (topic: string) => {
			if (controlId.length === 0) controlId = topic;
			origSenderSubscribe(topic);
		});
		const origSenderSend = baseSenderNet.sendMessage.bind(baseSenderNet);
		Reflect.set(
			baseSenderNet,
			"sendMessage",
			async (
				peerId: string,
				msg: Message,
				options?: { readonly signal?: AbortSignal; readonly acknowledged?: boolean }
			) => {
				if (startsWithBytes(msg.data, AUTHOR_SV_V2_DELTA_PREFIX)) {
					const entry = { acknowledged: options?.acknowledged, abortedDuringSend: false };
					sentMeta.push(entry);
					if (sentMeta.length === 1) {
						firstBatchStarted();
						await new Promise<void>((_resolve, reject) => {
							const sig = options?.signal;
							if (sig?.aborted) {
								entry.abortedDuringSend = true;
								reject(new Error("aborted"));
								return;
							}
							sig?.addEventListener(
								"abort",
								() => {
									entry.abortedDuringSend = true;
									reject(new Error("aborted"));
								},
								{ once: true }
							);
						});
					}
					return;
				}
				await origSenderSend(peerId, msg);
			}
		);
		const senderAdapter = new NodeRoomNetworkAdapter(
			baseSenderNet as unknown as DRPNetworkNode,
			new NodeEphemeralAdapter(baseSenderNet as unknown as DRPNetworkNode)
		);
		const senderPort = senderAdapter.open(
			objectId,
			peerA,
			() => Promise.resolve(undefined),
			() => undefined
		);
		expect(controlId.length).toBeGreaterThan(0);
		const batches = frameAuthorSvDeltaBatches({
			epochAnchorDigest: anchor,
			envelopes: Array.from({ length: 24 }, (_, idx) => new Uint8Array([0x0a, idx + 1, 0x12, 0x01, idx & 0xff])),
			maxVerticesPerBatch: 8,
		});
		expect(batches.length).toBe(3);

		senderPort.setAuthorSequenceVectorSync?.({
			read: (kind) => ({
				version: 2,
				kind,
				epochAnchorDigest: anchor,
				highSeqs: [24],
				gaps: [],
			}),
			diff: () =>
				Promise.resolve({
					mode: "delta" as const,
					missingVertices: [],
					batches,
					remoteAhead: false,
					signal: epochController.signal,
					release: () => {
						releaseCount++;
					},
				}),
		});

		// Deliver an SV v2 ask from peerB -> triggers delta send loop on senderAdapter.
		const askWire = encodeAuthorSequenceVector({
			version: 2,
			kind: "ask",
			epochAnchorDigest: anchor,
			highSeqs: [],
			gaps: [],
		});
		const routedAsk = senderAdapter.route(
			Message.create({
				data: askWire,
				objectId: controlId,
				sender: peerB,
				type: MessageType.MESSAGE_TYPE_CUSTOM,
			})
		);
		expect(routedAsk).toBe(true);
		await firstBatchStartedPromise;

		// Simulate originating epoch rollover aborting the plane-owned controller mid-transmission!
		epochController.abort(new Error("epoch rolled over"));
		await senderPort.close();

		expect(sentMeta.length).toBe(1);
		expect(sentMeta[0].acknowledged).toBe(true);
		expect(sentMeta[0].abortedDuringSend).toBe(true);
		expect(releaseCount).toBe(1);

		// Part (b) & (c): receiver paces unpacked envelopes through `admitEnvelope` at <= 8 in-flight
		// (never saturating the live plane's 32-job input pool) in FIFO causal order, and on queue
		// overflow (>256 queued envelopes) automatically sends an SV v2 repair reply once drained.
		let recvControlId = "";
		const recvSentRepair: Message[] = [];
		const baseRecvNet = fakeNetwork(peerB, false);
		Reflect.deleteProperty(baseRecvNet, "claimIngressEvidence");
		const origRecvSubscribe = baseRecvNet.subscribe.bind(baseRecvNet);
		Reflect.set(baseRecvNet, "getAllPeers", () => [peerA]);
		Reflect.set(baseRecvNet, "subscribeToPeerDisconnects", () => () => undefined);
		Reflect.set(baseRecvNet, "subscribe", (topic: string) => {
			if (recvControlId.length === 0) recvControlId = topic;
			origRecvSubscribe(topic);
		});
		Reflect.set(baseRecvNet, "sendMessage", (_peerId: string, msg: Message) => {
			if (startsWithBytes(msg.data, AUTHOR_SV_V2_PREFIX)) {
				recvSentRepair.push(msg);
			}

			return Promise.resolve();
		});
		const recvAdapter = new NodeRoomNetworkAdapter(
			baseRecvNet as unknown as DRPNetworkNode,
			new NodeEphemeralAdapter(baseRecvNet as unknown as DRPNetworkNode)
		);
		const recvPort = recvAdapter.open(
			objectId,
			peerA,
			() => Promise.resolve(undefined),
			() => undefined
		);
		expect(recvControlId.length).toBeGreaterThan(0);
		recvPort.setIngressHandler(
			`v3-ingress-${objectId}`,
			() => undefined,
			() => undefined
		);

		let inflight = 0;
		let peakInflight = 0;
		const admittedOrder: number[] = [];
		const pendingResolvers: Array<() => void> = [];
		recvPort.setAuthorSequenceVectorSync?.({
			read: (kind) => ({
				version: 2,
				kind,
				epochAnchorDigest: anchor,
				highSeqs: [admittedOrder.length],
				gaps: [],
			}),
			diff: () => ({
				mode: "fallback-exact" as const,
				reason: "anchor-mismatch" as const,
				missingVertices: [],
				batches: [],
				remoteAhead: false,
			}),
			admitEnvelope: async (msg: Message) => {
				inflight++;
				peakInflight = Math.max(peakInflight, inflight);
				admittedOrder.push(msg.data[1]);
				await new Promise<void>((resolve) => {
					pendingResolvers.push(resolve);
				});
				inflight--;
			},
		});

		// Deliver 10 batches of 30 envelopes (= 300 > MAX_SV_DELTA_QUEUED_ENVELOPES=256) before draining!
		for (let b = 0; b < 10; b++) {
			const batch = frameAuthorSvDeltaBatches({
				epochAnchorDigest: anchor,
				envelopes: Array.from(
					{ length: 30 },
					(_, idx) => new Uint8Array([0x0a, (b * 30 + idx + 1) & 0xff, 0x12, 0x01, b])
				),
				maxVerticesPerBatch: 30,
			})[0];
			expect(
				recvAdapter.route(
					Message.create({
						data: encodeAuthorSvDeltaBatch(batch),
						objectId: recvControlId,
						sender: peerA,
						type: MessageType.MESSAGE_TYPE_CUSTOM,
					})
				)
			).toBe(true);
		}

		// Drain all admitted envelopes and verify concurrency <= 8 AND automatic post-drain SV v2 repair!
		let steps = 0;
		while (pendingResolvers.length > 0 || (steps < 5 && recvSentRepair.length === 0)) {
			while (pendingResolvers.length > 0) {
				pendingResolvers.shift()?.();
			}
			await new Promise((resolve) => setTimeout(resolve, 2));
			if (++steps > 200) break;
		}
		await recvPort.close();

		expect(admittedOrder.length).toBeGreaterThanOrEqual(256);
		expect(admittedOrder.slice(0, 24)).toEqual(Array.from({ length: 24 }, (_, idx) => idx + 1));
		expect(peakInflight).toBeLessThanOrEqual(8);
		expect(peakInflight).toBeGreaterThan(0);
		expect(recvSentRepair.length).toBe(1);
	});

	it("10 (Codex Pass 18 regression): transient SV delta send failure preserves reverse reconciliation while epoch retirement cancels it", async () => {
		const objectId = "room:w2-sv-pass18-reverse-reconcile";
		const anchor = "9b".repeat(32);
		const peerA = "12D3KooWPass18PeerA";
		const peerB = "12D3KooWPass18PeerB";

		const runScenario = async (mode: "transient-error" | "epoch-retired") => {
			let controlId = "";
			const sentSvKinds: string[] = [];
			const diffController = new AbortController();
			let released = 0;

			const baseNet = fakeNetwork(peerA, false);
			Reflect.deleteProperty(baseNet, "claimIngressEvidence");
			const origSubscribe = baseNet.subscribe.bind(baseNet);
			Reflect.set(baseNet, "getAllPeers", () => [peerB]);
			Reflect.set(baseNet, "subscribeToPeerDisconnects", () => () => undefined);
			Reflect.set(baseNet, "subscribe", (topic: string) => {
				if (controlId.length === 0) controlId = topic;
				origSubscribe(topic);
			});
			Reflect.set(baseNet, "sendMessage", (_peerId: string, msg: Message, options?: { acknowledged?: boolean }) => {
				if (options?.acknowledged === true) {
					if (mode === "epoch-retired") {
						diffController.abort(new Error("epoch retired"));
					}
					return Promise.reject(new Error(mode === "epoch-retired" ? "epoch retired" : "transient transport timeout"));
				}
				if (startsWithBytes(msg.data, AUTHOR_SV_V2_PREFIX)) {
					const decoded = decodeAuthorSequenceVector(msg.data);
					sentSvKinds.push(decoded.kind);
				}

				return Promise.resolve();
			});

			const adapter = new NodeRoomNetworkAdapter(
				baseNet as unknown as DRPNetworkNode,
				new NodeEphemeralAdapter(baseNet as unknown as DRPNetworkNode)
			);
			const port = adapter.open(
				objectId,
				peerA,
				() => Promise.resolve(undefined),
				() => undefined
			);
			const batches = frameAuthorSvDeltaBatches({
				epochAnchorDigest: anchor,
				envelopes: [new Uint8Array([0x0a, 0x01, 0x12, 0x01, 0x01])],
				maxVerticesPerBatch: 16,
			});
			port.setAuthorSequenceVectorSync?.({
				read: (kind) => ({
					version: 2,
					kind,
					epochAnchorDigest: anchor,
					highSeqs: [1],
					gaps: [],
				}),
				diff: () => ({
					mode: "delta" as const,
					missingVertices: [],
					batches,
					remoteAhead: true,
					signal: diffController.signal,
					release: () => {
						released++;
					},
				}),
			});

			const askWire = encodeAuthorSequenceVector({
				version: 2,
				kind: "ask",
				epochAnchorDigest: anchor,
				highSeqs: [0, 3],
				gaps: [],
			});
			expect(
				adapter.route(
					Message.create({
						data: askWire,
						objectId: controlId,
						sender: peerB,
						type: MessageType.MESSAGE_TYPE_CUSTOM,
					})
				)
			).toBe(true);
			await new Promise((resolve) => setTimeout(resolve, 40));
			await port.close();
			return { sentSvKinds, released };
		};

		// (a) Transient send error on delta batch MUST still release egress budget AND send reverse "ask" SV!
		const transient = await runScenario("transient-error");
		expect(transient.released).toBe(1);
		expect(transient.sentSvKinds).toEqual(["ask"]);

		// (b) Epoch retirement (`diff.signal` aborted) MUST release egress budget AND cancel reverse repair!
		const retired = await runScenario("epoch-retired");
		expect(retired.released).toBe(1);
		expect(retired.sentSvKinds).toEqual([]);

		// (c) Pass 24 boundary regression: buildAuthorSequenceVector with MAX_SAFE_INTEGER clamps
		//     to a safe exclusive upper bound, marks truncated, and round-trips through encode/decode.
		const boundarySv = buildAuthorSequenceVector({
			authors: ["author-max"],
			epochAnchorDigest: anchor,
			heldSequencesByAuthor: new Map([["author-max", [0, 1, Number.MAX_SAFE_INTEGER]]]),
			kind: "ask",
		});
		expect(boundarySv.truncated).toBe(true);
		expect(boundarySv.highSeqs).toEqual([2]);
		expect(decodeAuthorSequenceVector(encodeAuthorSequenceVector(boundarySv))).toEqual(boundarySv);
	});

	it("11 (Codex Pass 19 regressions): restore currency uses durable issuedThrough inside open sequence blocks & Bloom sync is not advertised when sync traffic is structurally disabled", async () => {
		// (a) Strict-mode writer inside an open sequence block (`issuedThrough = 2 < lineage.next = 64`):
		//     On reopen, `confirmCurrent` MUST refuse `"behind-frontier"` when the room admitted seq 2
		//     (which is `>= issuedThrough` even though `< lineage.next`!), and accept `"current"` when admitted is 1.
		const dir = mkdtempSync(join(tmpdir(), "w2-pass19-restore-"));
		fixtureDirectories.add(dir);
		const fixture = await readinessHoldRoom({
			directory: dir,
			storageLayout: "room-database",
			writers: 1,
			parameters: { authorSequenceBlocks: 1 } as never,
			wrapApplication: (zone) => {
				const copy = { ...zone } as Record<string, unknown>;
				delete copy.writeBehindOperationActions;
				return Object.freeze(copy) as typeof zone;
			},
		});
		const creator = await fixture.open(0);
		const writer1 = await fixture.open(1);
		const baseStatement = requiredValue(creator.room.currencyStatement).call(creator.room);
		const writerAuthor = fixture.identities[1].author;

		await writer1.room.issue({ action: "placeBlock", id: "p19-0", kind: "wood", x: 0, y: 0 });
		await writer1.room.issue({ action: "placeBlock", id: "p19-1", kind: "wood", x: 1, y: 0 });
		await fixture.stop(writer1);
		await fixture.stop(creator);

		// Confirm open sequence block state: durable issuedThrough < reservation endpoint lineage.next.
		const inspectHost = createNodeV3RoomStorageHost({
			directory: dir,
			storageLayout: "room-database",
			initialization: () => "reopen",
		});
		const inspectStore = await inspectHost.openIssuance("peer-1");
		let issuedThrough: number;
		try {
			const sb = requiredValue(durableIssuanceSequenceBlocksForStore(inspectStore));
			const state = await sb.inspectSequenceBlockState({
				objectId: fixture.objectId,
				author: writerAuthor,
			});
			issuedThrough = state.issuedThrough;
			expect(issuedThrough).toBeGreaterThanOrEqual(2);
			expect(state.lineage.next).toBeGreaterThan(issuedThrough);
		} finally {
			await inspectStore.close();
		}

		// Reopen writer without creator auto-confirm: statement reporting admitted === issuedThrough
		// (`< lineage.next`!) MUST return "behind-frontier".
		const writerBehind = await fixture.open(1, { reopen: true });
		const behindVerdict = await requiredValue(writerBehind.room.confirmCurrent).call(writerBehind.room, {
			...baseStatement,
			frontiers: [[writerAuthor, issuedThrough]],
		});
		expect(behindVerdict).toBe("behind-frontier");
		await fixture.stop(writerBehind);

		// Reopen again: statement reporting admitted === issuedThrough - 1 (`< issuedThrough`) MUST return "current".
		const writerCurrent = await fixture.open(1, { reopen: true });
		const currentVerdict = await requiredValue(writerCurrent.room.confirmCurrent).call(writerCurrent.room, {
			...baseStatement,
			frontiers: [[writerAuthor, issuedThrough - 1]],
		});
		expect(currentVerdict).toBe("current");
		await fixture.stop(writerCurrent);

		// (b) DRPNetworkNode with `bloom_sync: true` + structural admission rejecting MESSAGE_TYPE_SYNC
		//     MUST NOT advertise `/drp/message/1.1.0/bloom-sync` to peers!
		const nodeProbe = new DRPNetworkNode({
			bloom_sync: true,
			bootstrap_peers: [],
			listen_addresses: ["/ip4/127.0.0.1/tcp/0/ws"],
			log_config: { level: "silent" },
		});
		const nodeBlocked = new DRPNetworkNode({
			bloom_sync: true,
			bootstrap_peers: [],
			listen_addresses: ["/ip4/127.0.0.1/tcp/0/ws"],
			log_config: { level: "silent" },
		});
		nodeBlocked.installMessageStructuralAdmission((structure) => {
			if ((structure.typeMask & 0b1111_1110) !== 0) {
				throw new Error("RETIRED_OBJECT_PROTOCOL");
			}
		});
		await nodeProbe.start();
		await nodeBlocked.start();
		try {
			const blockedAddr = nodeBlocked.getMultiaddrs()?.[0]?.toString();
			expect(blockedAddr).toBeDefined();
			await nodeProbe.connect([blockedAddr]);
			const deadline = Date.now() + 5_000;
			while (Date.now() < deadline && !nodeProbe.peerAdvertisesProtocol(nodeBlocked.peerId, DRP_HEADS_CHUNK_PROTOCOL)) {
				await new Promise((r) => setTimeout(r, 25));
			}
			expect(nodeProbe.peerAdvertisesProtocol(nodeBlocked.peerId, DRP_HEADS_CHUNK_PROTOCOL)).toBe(true);
			expect(nodeProbe.peerAdvertisesProtocol(nodeBlocked.peerId, DRP_BLOOM_SYNC_PROTOCOL)).toBe(false);
		} finally {
			await nodeProbe.stop();
			await nodeBlocked.stop();
		}
	});
});
