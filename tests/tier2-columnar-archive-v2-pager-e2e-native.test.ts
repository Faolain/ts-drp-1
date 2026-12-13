import { compareBytes, decodeCanonical, encodeCanonical, hashDomain } from "@ts-drp/canonical";
import {
	ARCHIVE_COLUMNAR_MAGIC,
	type ArchiveLimits,
	EMPTY_MERKLE_ROOT,
	inspectArchiveSegmentChunkPlan,
	readArchiveSegment,
	readArchiveSegmentContentOnly,
} from "@ts-drp/compaction";
import type { SnapshotChunkProtocolPort, SnapshotChunkProtocolStream } from "@ts-drp/network/snapshot-transfer";
import {
	type ArchiveContentRecord,
	archiveManifestToColdJoinPin,
	type ArchiveSchemaVersion,
	type ArchiveSegmentFetchRequest,
	type ArchiveSegmentFetchResult,
	type ArchiveSegmentTransport,
	createArchiveStorageSegmentProvider,
	createCompositeArchiveSegmentTransport,
	createHttpArchiveMirrorTransport,
	createV3RoomCreatorInviteMaterial,
	createV3RoomSession,
	createVerifiedArchiveContentPager,
	createVerifiedArchivePager,
	createVerifiedArchivePageSource,
	fetchVerifiedArchiveContentPage,
	type V3RoomSession,
	waitForV3RoomStartupForDiagnostics,
} from "@ts-drp/node/v3-room";
import { type ArchiveStorage, type ArchiveStorageCapacity, parseStorageObjectId } from "@ts-drp/storage";
import { Message } from "@ts-drp/types";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import { fakeNetwork } from "./fixtures/phase-4b-v3/live-snapshot.js";
import { ScriptedSnapshotChunkPort } from "./fixtures/phase-4c-v3/snapshot-pull-transport.js";
import {
	chatArchiveMessageKey,
	createChatArchiveHistoryClient,
	extractArchivedChatRecord,
} from "../examples/chat/src/archive-history.js";
import { openShippingChatCatalogs } from "../examples/chat/src/chat-catalogs.js";
import { CHAT_GENESIS_PROFILE } from "../examples/chat/src/profile.js";
import {
	createShippingChatSharesGenesisStateBytes,
	createShippingV3ChatApplication,
	type ShippingChatProjection,
} from "../examples/chat/src/v3-chat-application.js";
import { Keychain } from "../packages/keychain/src/keychain.js";
import {
	createCreatorSuccessorMaterialServer,
	readCreatorSuccessorExport,
} from "../packages/node/src/creator-adoption.js";
import { NodeEphemeralAdapter } from "../packages/node/src/ephemeral.js";
import {
	ARCHIVE_WIRE_RESPONSE_PREFIX,
	encodeArchiveWireResponse,
} from "../packages/node/src/internal/archive-live-bridge.js";
import { NodeRoomNetworkAdapter } from "../packages/node/src/room-network.js";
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

function createLinkedRoomNetworkPair(
	peerA: string,
	peerB: string
): {
	netA: ReturnType<typeof fakeNetwork>;
	netB: ReturnType<typeof fakeNetwork>;
	adapterA: NodeRoomNetworkAdapter;
	adapterB: NodeRoomNetworkAdapter;
} {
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
	): void => {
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

const DEFAULT_ARCHIVE_CAPACITY: ArchiveStorageCapacity = Object.freeze({
	maxArtifactBytes: 65_536,
	maxTotalEncodedBytes: 4 * 1024 * 1024,
	maxArtifacts: 512,
	maxAppendArtifacts: 128,
	maxAppendEncodedBytes: 2 * 1024 * 1024,
	maxControlBytes: 65_536,
	maxReadPageEntries: 64,
	maxReadPageBytes: 262_144,
	maxReadHandles: 4,
	maxQueuedCalls: 32,
});

interface InspectedArchiveSegment {
	readonly leafIndex: number;
	readonly schemaVersion: number;
	readonly segmentDigest: string;
	readonly recordCount: number;
	readonly chunkCount: number;
	readonly contentChunkBytes: number;
	readonly signatureChunkBytes: number;
	readonly descriptorBytes: number;
	readonly indexEntryBytes: number;
	readonly firstContentChunkMagicMatches: boolean;
}

async function inspectStoredSegments(
	store: ArchiveStorage,
	limits: ArchiveLimits
): Promise<{
	readonly totalStoredBytes: number;
	readonly totalContentBytes: number;
	readonly totalSignatureBytes: number;
	readonly segments: readonly InspectedArchiveSegment[];
}> {
	const status = await store.inspect();
	const reader = await store.acquireRead(status.position);
	try {
		const entries = await reader.readIndexPage({ afterLeafIndex: null, limit: Math.max(1, status.position.size) });
		const segments: InspectedArchiveSegment[] = [];
		let totalStoredBytes = 0;
		let totalContentBytes = 0;
		let totalSignatureBytes = 0;
		for (const entry of entries) {
			const decodedEntry = decodeCanonical(entry.exactCanonicalEntryBytes) as Record<string, unknown>;
			const segmentDigest = String(decodedEntry.segmentDigest);
			const descRef = await reader.lookupArtifact(segmentDigest);
			const descBytes = await reader.readArtifact(descRef);
			const descriptor = decodeCanonical(descBytes) as Record<string, unknown>;
			const plan = inspectArchiveSegmentChunkPlan({
				exactCanonicalDescriptorBytes: descBytes,
				expectedSegmentDigest: segmentDigest,
				limits,
			});
			let contentChunkBytes = 0;
			let signatureChunkBytes = 0;
			let firstContentChunkMagicMatches = false;
			for (let idx = 0; idx < plan.contentChunkDigests.length; idx++) {
				const chunkDigest = required(plan.contentChunkDigests[idx], "content chunk digest");
				const chunkRef = await reader.lookupArtifact(chunkDigest);
				const chunkBytes = await reader.readArtifact(chunkRef);
				if (idx === 0 && chunkBytes.byteLength >= ARCHIVE_COLUMNAR_MAGIC.byteLength) {
					firstContentChunkMagicMatches =
						compareBytes(chunkBytes.subarray(0, ARCHIVE_COLUMNAR_MAGIC.byteLength), ARCHIVE_COLUMNAR_MAGIC) === 0;
				}
				contentChunkBytes += chunkBytes.byteLength;
			}
			for (const sigDigest of plan.signatureChunkDigests) {
				const chunkRef = await reader.lookupArtifact(sigDigest);
				const chunkBytes = await reader.readArtifact(chunkRef);
				signatureChunkBytes += chunkBytes.byteLength;
			}
			totalContentBytes += contentChunkBytes;
			totalSignatureBytes += signatureChunkBytes;
			totalStoredBytes +=
				entry.exactCanonicalEntryBytes.byteLength + descBytes.byteLength + contentChunkBytes + signatureChunkBytes;
			segments.push(
				Object.freeze({
					leafIndex: entry.leafIndex,
					schemaVersion: Number(descriptor.schemaVersion),
					segmentDigest,
					recordCount: Number(descriptor.recordCount),
					chunkCount: Array.isArray(descriptor.chunks) ? descriptor.chunks.length : 0,
					contentChunkBytes,
					signatureChunkBytes,
					descriptorBytes: descBytes.byteLength,
					indexEntryBytes: entry.exactCanonicalEntryBytes.byteLength,
					firstContentChunkMagicMatches,
				})
			);
		}
		await reader.check();
		return { totalStoredBytes, totalContentBytes, totalSignatureBytes, segments };
	} finally {
		await reader.release();
	}
}

async function createLiveChatCreatorRoom(options: {
	readonly seed: string;
	readonly peerId: string;
	readonly coldPeerId: string;
	readonly limits: ArchiveLimits;
	readonly schemaVersion?: ArchiveSchemaVersion | undefined;
	readonly directory?: string | undefined;
	readonly reopen?: boolean | undefined;
	readonly existingInvite?: Awaited<ReturnType<typeof createV3RoomCreatorInviteMaterial>> | undefined;
	readonly existingObjectId?: string | undefined;
	readonly linked?: ReturnType<typeof createLinkedRoomNetworkPair> | undefined;
	readonly onArtifactRead?: ((digest: string, byteLength: number) => void) | undefined;
}): Promise<{
	readonly directory: string;
	readonly objectId: string;
	readonly creator: V3RoomSession<ShippingChatProjection>;
	readonly creatorKeychain: Keychain;
	readonly invite: Awaited<ReturnType<typeof createV3RoomCreatorInviteMaterial>>;
	readonly application: Awaited<ReturnType<typeof createShippingV3ChatApplication>>;
	readonly archiveStore: ArchiveStorage;
	readonly head: ReturnType<typeof createNodeRoomHeadAuthority>;
	readonly linked: ReturnType<typeof createLinkedRoomNetworkPair>;
}> {
	const directory = options.directory ?? mkdtempSync(join(tmpdir(), "tier2-archive-v2-"));
	directories.add(directory);
	const catalogEntry = openShippingChatCatalogs().shared;
	const catalog = catalogEntry.catalog;
	const blueprintDigest = catalogEntry.blueprintDigest;

	const creatorKeychain = new Keychain({ private_key_seed: options.seed });
	await creatorKeychain.start();
	openKeychains.add(creatorKeychain);

	const objectId =
		options.existingObjectId ??
		`${options.peerId}:${hex(hashDomain("tier2-archive-v2-object/v1", new TextEncoder().encode(directory))).slice(0, 32)}`;
	const exactCanonicalLatchedAclBytes = encodeCanonical({
		epoch: 0,
		kind: "drp-v3-latched-acl",
		objectId,
		members: [
			{
				author: creatorKeychain.localAuthorId,
				finalityKey: creatorKeychain.localAuthorId,
				groups: ["admin", "finality", "writer"],
			},
		],
		permissionless: false,
		version: CHAT_GENESIS_PROFILE.latchedAclVersion,
	});
	const application = await createShippingV3ChatApplication({
		catalog,
		blueprintDigest,
		exactCanonicalGenesisLatchedAclBytes: exactCanonicalLatchedAclBytes,
	});
	const signers = [{ publicKey: creatorKeychain.localAuthorId, signerId: "creator" }];
	const invite =
		options.existingInvite ??
		(await createV3RoomCreatorInviteMaterial({
			blueprintDigest,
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
		}));

	const linked = options.linked ?? createLinkedRoomNetworkPair(options.peerId, options.coldPeerId);
	const head = createNodeRoomHeadAuthority({
		filename: join(directory, "creator-head.sqlite"),
		initialization: { kind: options.reopen ? "reopen" : "create" },
	});
	openHeads.add(head);

	let archiveStoreRef: ArchiveStorage | undefined;
	const creator = await createV3RoomSession<ShippingChatProjection>({
		application,
		storageHost: createNodeV3RoomStorageHost({
			directory,
			initialization: () => (options.reopen ? "reopen" : "create"),
		}),
		author: creatorKeychain.localAuthorId,
		creatorInvite: invite,
		creatorFinalitySigner: await creatorKeychain.acquireLocalAuthorFinalitySigner(),
		openCreatorArchive: (scope) => {
			const rawStore = createNodeArchiveStorage({
				filename: join(directory, "creator-archive.sqlite"),
				initialization: options.reopen ? "reopen" : "create",
				objectId: scope.objectId,
				pinnedGenesisAnchorDigest: scope.pinnedGenesisAnchorDigest,
				capacity: DEFAULT_ARCHIVE_CAPACITY,
			});
			const wrappedStore: ArchiveStorage =
				options.onArtifactRead === undefined
					? rawStore
					: Object.freeze({
							...rawStore,
							acquireRead: async (position) => {
								const reader = await rawStore.acquireRead(position);
								return Object.freeze({
									...reader,
									readArtifact: async (ref) => {
										const bytes = await reader.readArtifact(ref);
										options.onArtifactRead?.(ref.digest, bytes.byteLength);
										return bytes;
									},
								});
							},
						});
			archiveStoreRef = rawStore;
			return Promise.resolve({
				store: wrappedStore,
				limits: options.limits,
				...(options.schemaVersion === undefined ? {} : { schemaVersion: options.schemaVersion }),
			});
		},
		createOperationAdmissionPolicy: application.createOperationAdmissionPolicy,
		databaseName: "creator-room",
		issuanceDatabaseName: "creator-room",
		migrationDatabaseNamespace: "creator-room",
		initialLogicalTime: 3,
		objectId,
		publicKeyBytes: Uint8Array.from(Buffer.from(creatorKeychain.localAuthorId, "hex")),
		roomHeadAuthority: head,
		signRegisteredVertexDigest: (digest) => creatorKeychain.signWithLocalAuthor(digest),
		onAcceptedVertex: () => undefined,
		onProjection: () => undefined,
		openTransport: (id) =>
			linked.adapterA.open(
				id,
				options.peerId,
				() => Promise.resolve(),
				() => undefined
			),
	});
	openRooms.add(creator);
	await waitForV3RoomStartupForDiagnostics(creator);
	return {
		directory,
		objectId,
		creator,
		creatorKeychain,
		invite,
		application,
		archiveStore: required(archiveStoreRef, "creator archiveStore"),
		head,
		linked,
	};
}

async function joinColdPeerAtLatestEpoch(params: {
	readonly directory: string;
	readonly objectId: string;
	readonly creatorPeerId: string;
	readonly coldPeerId: string;
	readonly creatorKeychain: Keychain;
	readonly invite: Awaited<ReturnType<typeof createV3RoomCreatorInviteMaterial>>;
	readonly application: Awaited<ReturnType<typeof createShippingV3ChatApplication>>;
	readonly linked: ReturnType<typeof createLinkedRoomNetworkPair>;
}): Promise<V3RoomSession<ShippingChatProjection>> {
	const coldPeerKeychain = new Keychain({ private_key_seed: `cold-joiner-${params.coldPeerId}` });
	await coldPeerKeychain.start();
	openKeychains.add(coldPeerKeychain);

	const host = createNodeV3RoomStorageHost({ directory: params.directory, initialization: () => "reopen" });
	const aheStore = await host.openAhe("creator-room--ahe");
	const snapshotStore = await host.openSnapshots("creator-room");
	const parsedObject = parseStorageObjectId(params.objectId);
	if (!parsedObject.ok) throw new TypeError("invalid objectId");
	const exported = await readCreatorSuccessorExport({
		store: aheStore,
		snapshotStore,
		catalog: params.application.catalog,
		objectId: parsedObject.value,
		pinnedGenesisAnchorDigest: params.invite.pinnedGenesisAnchorDigest,
		exactCanonicalGenesisAnchorPreimageBytes: params.invite.exactCanonicalGenesisAnchorPreimageBytes,
		detachedGenesisSignature: params.invite.detachedGenesisSignature,
	});
	const scope = await snapshotStore.openScope(exported.declaration);
	const read = scope.verificationQuarantine.open(new AbortController().signal);
	const snapshotChunks: Uint8Array[] = [];
	try {
		for (const descriptor of exported.declaration.chunks) {
			const chunk = await read.read(descriptor);
			if (chunk === undefined) throw new TypeError("snapshot chunk missing");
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
		new Map([[params.creatorPeerId, "honest"]]),
		params.coldPeerId
	);
	const materialServer = createCreatorSuccessorMaterialServer({
		identity: {
			author: params.creatorKeychain.localAuthorId,
			sign: (digest) => params.creatorKeychain.signWithLocalAuthor(digest),
			isAuthorizedAuthor: () => true,
		},
		localPeerId: params.creatorPeerId,
		manifestDigest: exported.declaration.scope.manifestDigest,
		material: exported.material,
		connectedPeers: () => [params.coldPeerId],
	});
	const deliveryPort: SnapshotChunkProtocolPort = {
		localPeerId: params.coldPeerId,
		connectedPeers: () => [params.creatorPeerId],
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
				read: async (maximum, options): Promise<Uint8Array | undefined> => {
					if (!isMaterial) return stream.read(maximum, options);
					options.signal.throwIfAborted();
					const frame = frames.shift();
					if (frame === undefined || frame.byteLength > maximum) throw new TypeError("MATERIAL_FRAME_INVALID");
					return frame;
				},
				write: async (bytes, options): Promise<void> => {
					const request = decodeCanonical(bytes) as Record<string, unknown>;
					if (request.kind !== "creator-successor-material-request") return stream.write(bytes, options);
					isMaterial = true;
					const inbound: SnapshotChunkProtocolStream = {
						peerId: params.coldPeerId,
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
	Reflect.set(params.linked.netB, "createSnapshotChunkProtocolHost", () => deliveryPort);

	const coldHead = createNodeRoomHeadAuthority({
		filename: join(params.directory, `cold-head-${params.coldPeerId}.sqlite`),
		initialization: { kind: "create" },
	});
	openHeads.add(coldHead);

	const coldPeer = await createV3RoomSession<ShippingChatProjection>({
		receiveOnly: true,
		application: params.application,
		storageHost: createNodeV3RoomStorageHost({ directory: params.directory, initialization: () => "create" }),
		author: coldPeerKeychain.localAuthorId,
		creatorInvite: params.invite,
		createOperationAdmissionPolicy: params.application.createOperationAdmissionPolicy,
		databaseName: `cold-${params.coldPeerId}`,
		issuanceDatabaseName: `cold-${params.coldPeerId}`,
		migrationDatabaseNamespace: `cold-${params.coldPeerId}`,
		initialLogicalTime: 3,
		objectId: params.objectId,
		publicKeyBytes: Uint8Array.from(Buffer.from(coldPeerKeychain.localAuthorId, "hex")),
		roomHeadAuthority: coldHead,
		signRegisteredVertexDigest: (digest) => coldPeerKeychain.signWithLocalAuthor(digest),
		onAcceptedVertex: () => undefined,
		onProjection: () => undefined,
		openTransport: (id) =>
			params.linked.adapterB.open(
				id,
				params.creatorPeerId,
				() => Promise.resolve(),
				() => undefined
			),
	});
	openRooms.add(coldPeer);
	await waitForV3RoomStartupForDiagnostics(coldPeer);
	await coldPeer.installCreatorSuccessor({ offer: exported.offer, peers: [params.creatorPeerId] });
	await snapshotStore.close();
	await aheStore.close();
	return coldPeer;
}

describe("Tier 2 #9: Live Columnar Archive v2 (v3-live.ts) + Verified Content Pager (v3-room.ts)", () => {
	it("seals live epochs into schemaVersion: 2 columnar segments by default with substantial byte-size reduction vs v1", async () => {
		const limits: ArchiveLimits = Object.freeze({
			maxSegmentBytes: 65_536,
			maxRecordsPerSegment: 12,
			chunkBytes: 16_384,
			maxChunks: 16,
			maxSegments: 16,
		});

		const v2Room = await createLiveChatCreatorRoom({
			seed: "tier2-v2-default-seed",
			peerId: "tier2-v2-creator",
			coldPeerId: "tier2-v2-cold",
			limits,
		});
		const v1Room = await createLiveChatCreatorRoom({
			seed: "tier2-v2-default-seed",
			peerId: "tier2-v1-creator",
			coldPeerId: "tier2-v1-cold",
			limits,
			schemaVersion: 1,
		});

		const emitEpochs = async (session: V3RoomSession<ShippingChatProjection>): Promise<void> => {
			for (let ep = 0; ep < 4; ep++) {
				for (let i = 0; i < 6; i++) {
					await session.issue({
						action: "message",
						clientOperationId: `ep${ep}-msg-${String(i).padStart(2, "0")}`,
						displayTimeMs: 1_791_662_400_000 + ep * 1000 + i,
						text: `Columnar archive epoch ${ep} message #${i}: verifying repeated structured metadata compression!`,
					});
				}
				const sealed = await session.sealEpoch();
				expect(sealed).toMatchObject({ ok: true, successorEpoch: ep + 1 });
				await session.adoptCreatorSuccessor();
			}
		};

		await emitEpochs(v2Room.creator);
		await emitEpochs(v1Room.creator);

		const v2Summary = await inspectStoredSegments(v2Room.archiveStore, limits);
		const v1Summary = await inspectStoredSegments(v1Room.archiveStore, limits);

		// Default live room emits schemaVersion: 2 columnar segments with drp-columnar-v1 magic & split signature chunks!
		expect(v2Summary.segments.length).toBeGreaterThanOrEqual(2);
		for (const seg of v2Summary.segments) {
			expect(seg.schemaVersion).toBe(2);
			expect(seg.chunkCount).toBeGreaterThanOrEqual(2);
			expect(seg.firstContentChunkMagicMatches).toBe(true);
			expect(seg.signatureChunkBytes).toBe(seg.recordCount * 64);
		}
		// Explicit v1 room emits schemaVersion: 1 segments.
		expect(v1Summary.segments.length).toBeGreaterThanOrEqual(2);
		for (const seg of v1Summary.segments) {
			expect(seg.schemaVersion).toBe(1);
			expect(seg.signatureChunkBytes).toBe(0);
		}

		// Real byte-size savings: v2 total stored bytes MUST be substantially smaller than v1!
		expect(v2Summary.totalStoredBytes).toBeLessThan(v1Summary.totalStoredBytes);
		const compressionRatio = Number((v1Summary.totalStoredBytes / v2Summary.totalStoredBytes).toFixed(2));
		const byteReductionPct = Number(
			(((v1Summary.totalStoredBytes - v2Summary.totalStoredBytes) / v1Summary.totalStoredBytes) * 100).toFixed(1)
		);
		expect(compressionRatio).toBeGreaterThan(2.0);
		console.info(
			`[TIER2-ARCHIVE-V2-LIVE-SAVINGS] ${JSON.stringify({
				v1TotalStoredBytes: v1Summary.totalStoredBytes,
				v2TotalStoredBytes: v2Summary.totalStoredBytes,
				v2ContentBytes: v2Summary.totalContentBytes,
				v2SignatureBytes: v2Summary.totalSignatureBytes,
				compressionRatio,
				byteReductionPct,
				segmentsV2: v2Summary.segments.length,
				segmentsV1: v1Summary.segments.length,
			})}`
		);
	}, 60_000);

	it("preserves 100% backward compatibility across v1-only, maxChunks=1 fallback, and mixed v1+v2 Merkle trees", async () => {
		const limits: ArchiveLimits = Object.freeze({
			maxSegmentBytes: 16_384,
			maxRecordsPerSegment: 4,
			chunkBytes: 4096,
			maxChunks: 8,
			maxSegments: 16,
		});

		// 1) Seal Epoch 0 as schemaVersion: 1, reopen and seal Epoch 1 as default schemaVersion: 2 -> mixed v1+v2 tree!
		const initial = await createLiveChatCreatorRoom({
			seed: "tier2-mixed-v1-v2-seed",
			peerId: "tier2-mixed-creator",
			coldPeerId: "tier2-mixed-cold",
			limits,
			schemaVersion: 1,
		});
		await initial.creator.issue({
			action: "message",
			clientOperationId: "v1-ep0-m0",
			displayTimeMs: 1_791_662_500_000,
			text: "legacy v1 epoch 0 alpha",
		});
		await initial.creator.issue({
			action: "message",
			clientOperationId: "v1-ep0-m1",
			displayTimeMs: 1_791_662_500_001,
			text: "legacy v1 epoch 0 beta",
		});
		expect(await initial.creator.sealEpoch()).toMatchObject({ ok: true, successorEpoch: 1 });
		await initial.creator.adoptCreatorSuccessor();

		await initial.creator.close();
		openRooms.delete(initial.creator);
		await initial.head.close();
		openHeads.delete(initial.head);

		// Reopen without specifying schemaVersion -> default schemaVersion: 2 for Epoch 1!
		const reopened = await createLiveChatCreatorRoom({
			seed: "tier2-mixed-v1-v2-seed",
			peerId: "tier2-mixed-creator",
			coldPeerId: "tier2-mixed-cold",
			limits,
			directory: initial.directory,
			reopen: true,
			existingInvite: initial.invite,
			existingObjectId: initial.objectId,
		});
		await reopened.creator.issue({
			action: "message",
			clientOperationId: "v2-ep1-m0",
			displayTimeMs: 1_791_662_501_000,
			text: "columnar v2 epoch 1 gamma",
		});
		await reopened.creator.issue({
			action: "message",
			clientOperationId: "v2-ep1-m1",
			displayTimeMs: 1_791_662_501_001,
			text: "columnar v2 epoch 1 delta",
		});
		expect(await reopened.creator.sealEpoch()).toMatchObject({ ok: true, successorEpoch: 2 });
		await reopened.creator.adoptCreatorSuccessor();

		const summary = await inspectStoredSegments(reopened.archiveStore, limits);
		const schemaVersions = summary.segments.map((s) => s.schemaVersion);
		expect(schemaVersions).toContain(1);
		expect(schemaVersions).toContain(2);

		// Both createVerifiedArchiveContentPager and createVerifiedArchivePager from @ts-drp/node/v3-room
		// verify and decode ALL mixed v1+v2 leaves identically!
		const localTransport = required(reopened.creator.createArchiveSegmentTransport?.(), "local archive transport");
		const manifest = required(await reopened.creator.readArchiveManifest?.(), "mixed archive manifest");
		expect(manifest.archiveRootDigest).toBe(reopened.creator.archiveRootDigest?.());

		const contentPager = createVerifiedArchiveContentPager({
			objectId: reopened.objectId,
			maxCachePages: 8,
			limits,
			source: createVerifiedArchivePageSource(localTransport),
			extract: extractArchivedChatRecord,
		});
		const fullPager = createVerifiedArchivePager({
			objectId: reopened.objectId,
			maxCachePages: 8,
			limits,
			source: createVerifiedArchivePageSource(localTransport),
			extract: extractArchivedChatRecord,
		});
		const pin = archiveManifestToColdJoinPin(manifest);
		expect(contentPager.bootstrap(pin).ok).toBe(true);
		expect(fullPager.bootstrap(pin).ok).toBe(true);

		const seenContentIds: string[] = [];
		const seenFullIds: string[] = [];
		for (let leaf = 0; leaf < manifest.archiveIndexSize; leaf++) {
			const cRes = await contentPager.getPage(leaf);
			const fRes = await fullPager.getPage(leaf);
			expect(cRes.ok).toBe(true);
			expect(fRes.ok).toBe(true);
			if (!cRes.ok || !fRes.ok) throw new Error("expected mixed page ok");
			expect(cRes.page.schemaVersion).toBe(summary.segments[leaf]?.schemaVersion);
			expect(cRes.page.records.map((r) => r.vertexDigest)).toEqual(fRes.page.records.map((r) => r.vertexDigest));
			for (const item of cRes.items) {
				if (item.status !== "tombstoned" && item.value.kind === "message") {
					seenContentIds.push(item.value.clientOperationId);
				}
			}
			for (const item of fRes.items) {
				if (item.status !== "tombstoned" && item.value.kind === "message") {
					seenFullIds.push(item.value.clientOperationId);
				}
			}
		}
		expect(seenContentIds).toEqual(seenFullIds);
		expect(seenContentIds).toEqual(["v1-ep0-m0", "v1-ep0-m1", "v2-ep1-m0", "v2-ep1-m1"]);

		// 2) Legacy maxChunks: 1 limit automatically falls back to schemaVersion: 1 when schemaVersion is omitted.
		const singleChunkLimits: ArchiveLimits = Object.freeze({
			maxSegmentBytes: 16_384,
			maxRecordsPerSegment: 4,
			chunkBytes: 16_384,
			maxChunks: 1,
			maxSegments: 8,
		});
		const singleChunkRoom = await createLiveChatCreatorRoom({
			seed: "tier2-maxchunks-1-seed",
			peerId: "tier2-mc1-creator",
			coldPeerId: "tier2-mc1-cold",
			limits: singleChunkLimits,
		});
		await singleChunkRoom.creator.issue({
			action: "message",
			clientOperationId: "mc1-m0",
			displayTimeMs: 1_791_662_510_000,
			text: "single chunk fallback message",
		});
		expect(await singleChunkRoom.creator.sealEpoch()).toMatchObject({ ok: true, successorEpoch: 1 });
		await singleChunkRoom.creator.adoptCreatorSuccessor();
		const mc1Summary = await inspectStoredSegments(singleChunkRoom.archiveStore, singleChunkLimits);
		expect(mc1Summary.segments.every((s) => s.schemaVersion === 1)).toBe(true);

		// 3) Invalid schemaVersion on openCreatorArchive fails closed at startup without leaking handles.
		const badDir = mkdtempSync(join(tmpdir(), "tier2-bad-schema-"));
		directories.add(badDir);
		let badSchemaError: unknown;
		try {
			await createLiveChatCreatorRoom({
				seed: "tier2-bad-schema-seed",
				peerId: "tier2-bad-creator",
				coldPeerId: "tier2-bad-cold",
				limits,
				directory: badDir,
				schemaVersion: 3 as unknown as ArchiveSchemaVersion,
			});
		} catch (error) {
			badSchemaError = error;
		}
		expect(badSchemaError).toBeDefined();
		const errorText =
			badSchemaError instanceof AggregateError
				? [
						badSchemaError.message,
						...badSchemaError.errors.map((e) => (e instanceof Error ? e.message : String(e))),
					].join(" | ")
				: badSchemaError instanceof Error
					? badSchemaError.message
					: String(badSchemaError);
		expect(errorText).toMatch(/schemaVersion/u);
	}, 60_000);

	it("pages verified content-only scrollback via createVerifiedArchiveContentPager over live ts-drp-room-archive-request-v1 and HTTP mirror with 0 signature chunks fetched", async () => {
		const limits: ArchiveLimits = Object.freeze({
			maxSegmentBytes: 32_768,
			maxRecordsPerSegment: 4,
			chunkBytes: 8192,
			maxChunks: 8,
			maxSegments: 16,
		});
		const readDigests: string[] = [];
		const creatorPeerId = "tier2-p2p-creator";
		const coldPeerId = "tier2-p2p-cold";

		const live = await createLiveChatCreatorRoom({
			seed: "tier2-p2p-content-pager-seed",
			peerId: creatorPeerId,
			coldPeerId,
			limits,
			onArtifactRead: (digest) => {
				readDigests.push(digest);
			},
		});

		// Empty archive (epoch 0): pager cleanly reports ARCHIVE_UNCOMMITTED for leaf 0 without touching the network.
		const emptyManifest = required(await live.creator.readArchiveManifest?.(), "empty manifest");
		expect(emptyManifest.archiveRootDigest).toBe(EMPTY_ROOT_HEX);
		expect(emptyManifest.archiveIndexSize).toBe(0);
		expect(emptyManifest.lastArchivedOrdinal).toBe(-1);
		let emptySourceCalls = 0;
		const emptyPager = createVerifiedArchiveContentPager({
			objectId: live.objectId,
			maxCachePages: 2,
			limits,
			source: {
				fetchLeafPage: () => {
					emptySourceCalls++;
					return Promise.resolve({ status: "unavailable" as const });
				},
			},
			extract: extractArchivedChatRecord,
		});
		expect(emptyPager.bootstrap(archiveManifestToColdJoinPin(emptyManifest)).ok).toBe(true);
		const emptyPage = await emptyPager.getPage(0);
		expect(emptyPage).toMatchObject({ ok: false, code: "ARCHIVE_UNCOMMITTED" });
		expect(emptySourceCalls).toBe(0);

		// Seal 2 epochs of 6 messages each (12 messages total -> multi-page v2 archive!)
		for (let ep = 0; ep < 2; ep++) {
			for (let i = 0; i < 6; i++) {
				await live.creator.issue({
					action: "message",
					clientOperationId: `p2p-e${ep}-m${i}`,
					displayTimeMs: 1_791_662_600_000 + ep * 1000 + i,
					text: `Live P2P content-only scrollback epoch ${ep} item ${i}`,
				});
			}
			expect(await live.creator.sealEpoch()).toMatchObject({ ok: true, successorEpoch: ep + 1 });
			await live.creator.adoptCreatorSuccessor();
		}

		const certifiedRoot = required(live.creator.archiveRootDigest?.(), "certified root");
		expect(certifiedRoot).not.toBe(EMPTY_ROOT_HEX);

		// Collect the exact set of signature chunk digests stored in creator SQLite so we can prove 0 were ever read!
		const signatureDigestSet = new Set<string>();
		const storeStatus = await live.archiveStore.inspect();
		const inspectReader = await live.archiveStore.acquireRead(storeStatus.position);
		try {
			const entries = await inspectReader.readIndexPage({ afterLeafIndex: null, limit: storeStatus.position.size });
			for (const entry of entries) {
				const decodedEntry = decodeCanonical(entry.exactCanonicalEntryBytes) as Record<string, unknown>;
				const segDigest = String(decodedEntry.segmentDigest);
				const descBytes = await inspectReader.readArtifact(await inspectReader.lookupArtifact(segDigest));
				const plan = inspectArchiveSegmentChunkPlan({
					exactCanonicalDescriptorBytes: descBytes,
					expectedSegmentDigest: segDigest,
					limits,
				});
				expect(plan.schemaVersion).toBe(2);
				expect(plan.signatureChunkDigests.length).toBeGreaterThanOrEqual(1);
				for (const d of plan.signatureChunkDigests) signatureDigestSet.add(d);
			}
		} finally {
			await inspectReader.release();
		}
		expect(signatureDigestSet.size).toBeGreaterThanOrEqual(4);

		// Brand-new cold peer joins at Epoch 2 with 0 archive bytes transferred!
		const coldPeer = await joinColdPeerAtLatestEpoch({
			directory: live.directory,
			objectId: live.objectId,
			creatorPeerId,
			coldPeerId,
			creatorKeychain: live.creatorKeychain,
			invite: live.invite,
			application: live.application,
			linked: live.linked,
		});
		expect(coldPeer.authority()?.epoch).toBe(2);
		expect(coldPeer.archiveRootDigest?.()).toBe(certifiedRoot);

		readDigests.length = 0;

		const peerTransport = required(
			coldPeer.createArchiveSegmentTransport?.({ peerIds: [creatorPeerId], limits }),
			"cold peer transport"
		);
		const manifest = required(await coldPeer.readArchiveManifest?.({ peerIds: [creatorPeerId] }), "cold peer manifest");
		expect(manifest.archiveRootDigest).toBe(certifiedRoot);
		expect(manifest.archiveIndexSize).toBeGreaterThanOrEqual(4);

		// 1) Page ALL leaves using createVerifiedArchiveContentPager (from @ts-drp/node/v3-room) over live P2P wire!
		const contentPager = createVerifiedArchiveContentPager({
			objectId: live.objectId,
			maxCachePages: 2,
			limits,
			source: createVerifiedArchivePageSource(peerTransport),
			extract: extractArchivedChatRecord,
		});
		const pin = archiveManifestToColdJoinPin(manifest);
		expect(contentPager.bootstrap(pin).ok).toBe(true);
		expect(contentPager.inspect().transferredBytes).toBe(0);

		// Hot overlay: edit p2p-e0-m1 and tombstone p2p-e0-m0 (plus attempt resurrection edit!)
		const keyM0 = chatArchiveMessageKey(live.creatorKeychain.localAuthorId, "p2p-e0-m0");
		const keyM1 = chatArchiveMessageKey(live.creatorKeychain.localAuthorId, "p2p-e0-m1");
		contentPager.applyOverlay({ kind: "tombstone", key: keyM0, version: 1 });
		contentPager.applyOverlay({
			kind: "edit",
			key: keyM0,
			version: 99,
			value: {
				kind: "message",
				author: live.creatorKeychain.localAuthorId,
				clientOperationId: "p2p-e0-m0",
				displayTimeMs: 1_791_662_600_000,
				text: "FORBIDDEN RESURRECTION",
				epoch: 0,
				ordinal: 0,
				vertexDigest: "0".repeat(64),
			},
		});
		contentPager.applyOverlay({
			kind: "edit",
			key: keyM1,
			version: 2,
			value: {
				kind: "message",
				author: live.creatorKeychain.localAuthorId,
				clientOperationId: "p2p-e0-m1",
				displayTimeMs: 1_791_662_600_001,
				text: "EDITED CONTENT-ONLY TEXT",
				epoch: 0,
				ordinal: 1,
				vertexDigest: "1".repeat(64),
			},
		});

		const contentVisibleTexts = new Map<string, string>();
		for (let leaf = manifest.archiveIndexSize - 1; leaf >= 0; leaf--) {
			const res = await contentPager.getPage(leaf);
			expect(res.ok).toBe(true);
			if (!res.ok) throw new Error(res.detail);
			expect(res.fromCache).toBe(false);
			expect(res.page.schemaVersion).toBe(2);
			expect(res.page.signatureChunkDigests.length).toBeGreaterThanOrEqual(1);
			for (const item of res.items) {
				if (item.status === "tombstoned") continue;
				if (item.value.kind === "message") {
					contentVisibleTexts.set(item.value.clientOperationId, item.value.text);
				}
			}
		}

		// Zero signature chunks were EVER read from creator SQLite during content-only P2P scrollback!
		const sigReadsDuringContentScrollback = readDigests.filter((d) => signatureDigestSet.has(d)).length;
		expect(sigReadsDuringContentScrollback).toBe(0);

		// Overlay semantics verified!
		expect(contentVisibleTexts.has("p2p-e0-m0")).toBe(false);
		expect(contentVisibleTexts.get("p2p-e0-m1")).toBe("EDITED CONTENT-ONLY TEXT");
		expect(contentVisibleTexts.size).toBe(11);

		// LRU cache hit + eviction bound verified!
		const cachedLeaf = 0;
		const cacheHit = await contentPager.getPage(cachedLeaf);
		expect(cacheHit.ok).toBe(true);
		if (cacheHit.ok) expect(cacheHit.fromCache).toBe(true);
		expect(contentPager.inspect().cachedPageCount).toBeLessThanOrEqual(2);
		expect(contentPager.inspect().cacheHits).toBe(1);

		// Out-of-range leaf returns ARCHIVE_UNCOMMITTED cleanly!
		const outOfRange = await contentPager.getPage(manifest.archiveIndexSize);
		expect(outOfRange).toMatchObject({ ok: false, code: "ARCHIVE_UNCOMMITTED" });

		// Compare transferred wire bytes vs full createVerifiedArchivePager (which pulls signatures too!)
		const contentWireBytes = contentPager.inspect().transferredBytes;
		const fullPager = createVerifiedArchivePager({
			objectId: live.objectId,
			maxCachePages: 2,
			limits,
			source: createVerifiedArchivePageSource(peerTransport),
			extract: extractArchivedChatRecord,
		});
		expect(fullPager.bootstrap(pin).ok).toBe(true);
		for (let leaf = 0; leaf < manifest.archiveIndexSize; leaf++) {
			const res = await fullPager.getPage(leaf);
			expect(res.ok).toBe(true);
		}
		const fullWireBytes = fullPager.inspect().transferredBytes;
		const sigReadsDuringFullAudit = readDigests.filter((d) => signatureDigestSet.has(d)).length;
		expect(sigReadsDuringFullAudit).toBeGreaterThanOrEqual(manifest.archiveIndexSize);
		expect(contentWireBytes).toBeLessThan(fullWireBytes);
		// Exact signature byte savings = totalArchivedRecords * 64 bytes!
		expect(fullWireBytes - contentWireBytes).toBeGreaterThanOrEqual(12 * 64);

		// 2) Chat history client in readMode: "content-only" (as used by examples/chat/src/chat-room.ts)
		readDigests.length = 0;
		const chatContentClient = createChatArchiveHistoryClient({
			objectId: live.objectId,
			transport: peerTransport,
			limits,
			maxCachePages: 4,
			readMode: "content-only",
		});
		expect((await chatContentClient.bootstrapFromSession(coldPeer, { peerIds: [creatorPeerId] })).ok).toBe(true);
		let chatPages = 0;
		for (;;) {
			const loaded = await chatContentClient.loadOlderPage();
			if (!loaded.ok) {
				expect(loaded.code).toBe("ARCHIVE_NO_OLDER_PAGES");
				break;
			}
			expect(loaded.page.schemaVersion).toBe(2);
			chatPages++;
		}
		expect(chatPages).toBe(manifest.archiveIndexSize);
		expect(readDigests.filter((d) => signatureDigestSet.has(d)).length).toBe(0);

		// 3) Pluggable HTTP mirror serving readMode=content-only!
		readDigests.length = 0;
		const storageProvider = createArchiveStorageSegmentProvider({
			store: live.archiveStore,
			objectId: live.objectId,
			readEpoch: () => 2,
			limits,
		});
		const httpMirror = createHttpArchiveMirrorTransport({
			baseUrl: "https://mirror.example.test",
			fetch: async (urlInput) => {
				const url = new URL(String(urlInput));
				if (url.pathname === "/archive/v1/manifest") {
					const m = await storageProvider.getManifest({ objectId: url.searchParams.get("objectId") ?? "" });
					const wire = encodeArchiveWireResponse({ kind: "manifest", requestId: "a".repeat(32), manifest: m });
					return new Response(Buffer.from(wire.subarray(ARCHIVE_WIRE_RESPONSE_PREFIX.byteLength)), { status: 200 });
				}
				if (url.pathname === "/archive/v1/segment") {
					const readMode = url.searchParams.get("readMode") === "content-only" ? ("content-only" as const) : undefined;
					const seg = await storageProvider.getSegment({
						objectId: url.searchParams.get("objectId") ?? "",
						archiveRootDigest: url.searchParams.get("root") ?? "",
						archiveIndexSize: Number(url.searchParams.get("size") ?? "0"),
						leafIndex: Number(url.searchParams.get("leaf") ?? "0"),
						...(readMode === undefined ? {} : { readMode }),
					});
					const wire = encodeArchiveWireResponse({ kind: "segment", requestId: "b".repeat(32), result: seg });
					return new Response(Buffer.from(wire.subarray(ARCHIVE_WIRE_RESPONSE_PREFIX.byteLength)), { status: 200 });
				}
				return new Response(null, { status: 404 });
			},
		});
		const mirrorPager = createVerifiedArchiveContentPager({
			objectId: live.objectId,
			maxCachePages: 4,
			limits,
			source: createVerifiedArchivePageSource(httpMirror),
			extract: extractArchivedChatRecord,
		});
		expect(mirrorPager.bootstrap(pin).ok).toBe(true);
		const mirrorLeaf0 = await mirrorPager.getPage(0);
		expect(mirrorLeaf0.ok).toBe(true);
		if (mirrorLeaf0.ok) {
			expect(mirrorLeaf0.page.schemaVersion).toBe(2);
			expect(mirrorLeaf0.page.records.length).toBeGreaterThan(0);
		}
		expect(readDigests.filter((d) => signatureDigestSet.has(d)).length).toBe(0);
	}, 60_000);

	it("fails closed on tampered contentChunks, forged Merkle proofs, wrong roots, withheld leaves, rollback pins, and fails over cleanly via composite transport", async () => {
		const limits: ArchiveLimits = Object.freeze({
			maxSegmentBytes: 16_384,
			maxRecordsPerSegment: 4,
			chunkBytes: 4096,
			maxChunks: 8,
			maxSegments: 16,
		});
		const live = await createLiveChatCreatorRoom({
			seed: "tier2-tamper-seed",
			peerId: "tier2-tamper-creator",
			coldPeerId: "tier2-tamper-cold",
			limits,
		});
		for (let i = 0; i < 4; i++) {
			await live.creator.issue({
				action: "message",
				clientOperationId: `t-m${i}`,
				displayTimeMs: 1_791_662_700_000 + i,
				text: `Tamper check message ${i}`,
			});
		}
		expect(await live.creator.sealEpoch()).toMatchObject({ ok: true, successorEpoch: 1 });
		await live.creator.adoptCreatorSuccessor();

		const honestProvider = createArchiveStorageSegmentProvider({
			store: live.archiveStore,
			objectId: live.objectId,
			readEpoch: () => 1,
			limits,
		});
		const manifest = required(await honestProvider.getManifest({ objectId: live.objectId }), "honest manifest");
		const pin = archiveManifestToColdJoinPin(manifest);
		const honestSeg = await honestProvider.getSegment({
			objectId: live.objectId,
			archiveRootDigest: pin.archiveIndexRoot,
			archiveIndexSize: pin.archiveIndexSize,
			leafIndex: 0,
			readMode: "content-only",
		});
		expect(honestSeg.status).toBe("ok");
		if (honestSeg.status !== "ok") throw new Error("expected honest ok segment");

		const makeTransport = (result: ArchiveSegmentFetchResult): ArchiveSegmentTransport => ({
			getManifest: () => Promise.resolve(manifest),
			getSegment: (_req: ArchiveSegmentFetchRequest) => Promise.resolve(result),
		});

		// 1) Tampered contentChunk byte -> ARCHIVE_PROOF_INVALID!
		const tamperedChunks = new Map<string, Uint8Array>();
		for (const [k, v] of honestSeg.chunks.entries()) {
			const copy = v.slice();
			copy[copy.length - 1] ^= 0xff;
			tamperedChunks.set(k, copy);
		}
		const tamperedChunkResult = await fetchVerifiedArchiveContentPage({
			pin,
			leafIndex: 0,
			limits,
			source: createVerifiedArchivePageSource(makeTransport({ ...honestSeg, chunks: tamperedChunks })),
		});
		expect(tamperedChunkResult).toMatchObject({ ok: false, code: "ARCHIVE_PROOF_INVALID" });

		// 2) Tampered Merkle inclusion proof / entry bytes -> ARCHIVE_PROOF_INVALID!
		const badEntry = honestSeg.exactCanonicalEntryBytes.slice();
		badEntry[badEntry.length - 1] ^= 0x01;
		const tamperedProofResult = await fetchVerifiedArchiveContentPage({
			pin,
			leafIndex: 0,
			limits,
			source: createVerifiedArchivePageSource(makeTransport({ ...honestSeg, exactCanonicalEntryBytes: badEntry })),
		});
		expect(tamperedProofResult).toMatchObject({ ok: false, code: "ARCHIVE_PROOF_INVALID" });

		// 3) Dishonest source serving a valid segment under the wrong archiveIndexRoot -> ARCHIVE_PROOF_INVALID!
		const wrongRootResult = await fetchVerifiedArchiveContentPage({
			pin: { ...pin, archiveIndexRoot: "ff".repeat(32) },
			leafIndex: 0,
			limits,
			source: createVerifiedArchivePageSource(makeTransport(honestSeg)),
		});
		expect(wrongRootResult).toMatchObject({ ok: false, code: "ARCHIVE_PROOF_INVALID" });

		// 4) Truncated/empty chunks map -> ARCHIVE_PROOF_INVALID!
		const missingChunkResult = await fetchVerifiedArchiveContentPage({
			pin,
			leafIndex: 0,
			limits,
			source: createVerifiedArchivePageSource(makeTransport({ ...honestSeg, chunks: new Map() })),
		});
		expect(missingChunkResult).toMatchObject({ ok: false, code: "ARCHIVE_PROOF_INVALID" });

		// 5) Withheld certified leaf (unavailable OR maliciously claiming uncommitted) -> CERTIFIED_UNAVAILABLE!
		for (const withheld of [
			{ status: "unavailable" as const, reason: "withheld" },
			{ status: "uncommitted" as const, reason: "forged uncommitted" },
		]) {
			const withheldRes = await fetchVerifiedArchiveContentPage({
				pin,
				leafIndex: 0,
				limits,
				source: createVerifiedArchivePageSource(makeTransport(withheld)),
			});
			expect(withheldRes).toMatchObject({ ok: false, code: "CERTIFIED_UNAVAILABLE" });
		}

		// 6) Rollback / equivocated pin rejected fail-closed!
		const pager = createVerifiedArchiveContentPager({
			objectId: live.objectId,
			maxCachePages: 2,
			limits,
			source: createVerifiedArchivePageSource(honestProvider),
			extract: extractArchivedChatRecord,
		});
		expect(pager.bootstrap(pin).ok).toBe(true);
		expect(pager.bootstrap({ ...pin, epoch: 0 })).toMatchObject({ ok: false, code: "ARCHIVE_PIN_STALE_ROLLBACK" });
		expect(pager.bootstrap({ ...pin, archiveIndexRoot: "ee".repeat(32) })).toMatchObject({
			ok: false,
			code: "ARCHIVE_PIN_STALE_ROLLBACK",
		});

		// 7) Composite transport rejects tampered primary in content-only mode and fails over cleanly to honest mirror!
		const composite = createCompositeArchiveSegmentTransport({
			sources: [makeTransport({ ...honestSeg, chunks: tamperedChunks }), honestProvider],
			limits,
		});
		const failoverPager = createVerifiedArchiveContentPager<string>({
			objectId: live.objectId,
			maxCachePages: 2,
			limits,
			source: createVerifiedArchivePageSource(composite),
			extract: (record: ArchiveContentRecord) => ({ key: record.vertexDigest, value: record.vertexDigest }),
		});
		expect(failoverPager.bootstrap(pin).ok).toBe(true);
		const failoverPage = await failoverPager.getPage(0);
		expect(failoverPage.ok).toBe(true);
		if (failoverPage.ok) {
			expect(failoverPage.page.schemaVersion).toBe(2);
			expect(failoverPage.page.records.length).toBeGreaterThan(0);
		}
		expect(composite.telemetry()).toMatchObject({
			rejectedTamperedSources: 1,
			failovers: 1,
			verifiedSegments: 1,
		});

		// 8) Cross-check: readArchiveSegment (full) and readArchiveSegmentContentOnly agree byte-for-byte on preimages!
		const fullSeg = await honestProvider.getSegment({
			objectId: live.objectId,
			archiveRootDigest: pin.archiveIndexRoot,
			archiveIndexSize: pin.archiveIndexSize,
			leafIndex: 0,
		});
		expect(fullSeg.status).toBe("ok");
		if (fullSeg.status === "ok") {
			const fullRecords = readArchiveSegment({
				exactCanonicalDescriptorBytes: fullSeg.exactCanonicalDescriptorBytes,
				expectedSegmentDigest: fullSeg.segmentDigest,
				chunks: fullSeg.chunks,
				limits,
			});
			const contentOnly = readArchiveSegmentContentOnly({
				exactCanonicalDescriptorBytes: honestSeg.exactCanonicalDescriptorBytes,
				expectedSegmentDigest: honestSeg.segmentDigest,
				chunks: honestSeg.chunks,
				limits,
			});
			expect(contentOnly.schemaVersion).toBe(2);
			expect(contentOnly.records.length).toBe(fullRecords.length);
			for (let i = 0; i < fullRecords.length; i++) {
				expect(contentOnly.records[i]?.ordinal).toBe(fullRecords[i]?.ordinal);
				expect(contentOnly.records[i]?.vertexDigest).toBe(fullRecords[i]?.vertexDigest);
				expect(
					compareBytes(
						required(contentOnly.records[i]?.exactCanonicalPreimageBytes),
						required(fullRecords[i]?.exactCanonicalPreimageBytes)
					)
				).toBe(0);
			}
		}
	}, 60_000);
});
