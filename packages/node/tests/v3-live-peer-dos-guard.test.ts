import { toCanvasWireOperation } from "@ts-drp/blueprints/v3-canvas";
import { encodeCanonical, hashDomain } from "@ts-drp/canonical";
import { createCurrentAnchorTrustStore } from "@ts-drp/control-plane";
import type { DurableIssuanceStore } from "@ts-drp/issuance-store";
import type { DurableLiveJournalStore, LiveJournalScope } from "@ts-drp/live-journal";
import { MessageQueueManager } from "@ts-drp/message-queue";
import { DRP_MESSAGE_PROTOCOL } from "@ts-drp/network";
import { type AheDurableStore, parseStorageObjectId } from "@ts-drp/storage";
import { type DRPNetworkNode, Message, MessageType, V3Envelope } from "@ts-drp/types";
import { generateKeyPairSync, type KeyObject, sign as nodeCryptoSign } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { describe, expect, it, vi } from "vitest";

import { createV3CanvasApplication } from "../src/applications/canvas.js";
import type { NodeEphemeralAdapter } from "../src/ephemeral.js";
import { AUTHOR_SV_V2_VERSION, encodeAuthorSvDeltaBatch } from "../src/internal/author-sequence-vector.js";
import {
	classifyInvalidDurableVertex,
	DEFAULT_PEER_INGRESS_GUARD_OPTIONS,
	getPeerDurableIngressGuard,
	PeerDurableIngressGuard,
	type PeerDurableIngressGuardOptions,
	type PeerIngressStrikeReason,
} from "../src/internal/peer-ingress-guard.js";
import { NodeRoomNetworkAdapter } from "../src/room-network.js";
import {
	activateV3LivePlane,
	deactivateV3LivePlaneJoined,
	prepareV3LiveGeneration,
	recoverV3LiveReplica,
	routeV3Ingress,
	routeV3RetainedIngress,
	type V3PlaneHandle,
	v3PlaneIngressSettled,
} from "../src/v3-live.js";
import { createV3RoomCreatorInviteMaterial } from "../src/v3-room.js";

vi.hoisted(() => {
	const originalWarn = console.warn;
	vi.spyOn(console, "warn").mockImplementation((...values: unknown[]) => {
		if (values[0] !== "::v3-ingress") Reflect.apply(originalWarn, console, values);
	});
});

interface Ed25519Identity {
	readonly author: string;
	readonly publicKeyBytes: Uint8Array;
	readonly privateKey: KeyObject;
	signDigest(digest: Uint8Array): Uint8Array;
}

function createEd25519Identity(): Ed25519Identity {
	const { publicKey, privateKey } = generateKeyPairSync("ed25519");
	const spki = publicKey.export({ format: "der", type: "spki" });
	const raw = new Uint8Array(spki.subarray(spki.byteLength - 32));
	const author = lowerHex(raw);
	return Object.freeze({
		author,
		publicKeyBytes: raw,
		privateKey,
		signDigest: (digest: Uint8Array): Uint8Array => new Uint8Array(nodeCryptoSign(null, digest, privateKey)),
	});
}

function lowerHex(bytes: Uint8Array): string {
	return Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
}

function paintOperation(x: number, y: number, id: string): Readonly<Record<string, unknown>> {
	return toCanvasWireOperation({ action: "paint", offset: [x, y], rgb: [10, 20, 30] }, id);
}

function encodeSignedVertex(input: {
	readonly anchor: string;
	readonly author: string;
	readonly authorSequence: number;
	readonly dependencies: readonly string[];
	readonly epoch: number;
	readonly logicalTime: number;
	readonly objectId: string;
	readonly operation: Readonly<Record<string, unknown>>;
	readonly protocolMajor?: number;
	signDigest(digest: Uint8Array): Uint8Array;
}): Readonly<{
	readonly canonicalPreimageBytes: Uint8Array;
	readonly digest: Uint8Array;
	readonly digestHex: string;
	readonly signature: Uint8Array;
	readonly wireBytes: Uint8Array;
}> {
	const canonicalPreimageBytes = encodeCanonical({
		anchor: input.anchor,
		author: input.author,
		authorSequence: input.authorSequence,
		dependencies: [...input.dependencies],
		epoch: input.epoch,
		kind: "drp-vertex",
		logicalTime: input.logicalTime,
		objectId: input.objectId,
		operation: input.operation,
		protocolMajor: input.protocolMajor ?? 3,
	});
	const digest = hashDomain("ts-drp/vertex/v3", canonicalPreimageBytes);
	const signature = input.signDigest(digest);
	const wireBytes = V3Envelope.encode({
		canonicalPreimage: canonicalPreimageBytes,
		signature,
	}).finish();
	return Object.freeze({
		canonicalPreimageBytes,
		digest,
		digestHex: lowerHex(digest),
		signature,
		wireBytes,
	});
}

interface LiveHarness {
	readonly objectId: string;
	readonly anchorDigest: string;
	readonly topic: string;
	readonly localPeerId: string;
	readonly creator: Ed25519Identity;
	readonly peerWriter: Ed25519Identity;
	readonly outsider: Ed25519Identity;
	readonly networkNode: DRPNetworkNode;
	readonly disconnectSpy: ReturnType<typeof vi.fn>;
	readonly roomNetwork: NodeRoomNetworkAdapter;
	readonly roomPort: ReturnType<NodeRoomNetworkAdapter["open"]>;
	readonly handle: V3PlaneHandle;
	readonly admittedDigests: string[];
	sendGossip(senderPeerId: string, wireBytes: Uint8Array): boolean;
	sendDirectEnvelope(senderPeerId: string, wireBytes: Uint8Array): boolean;
	sendSvDeltaBatch(senderPeerId: string, envelopes: readonly Uint8Array[]): boolean;
	waitSettled(): Promise<void>;
	close(): Promise<void>;
}

async function createLiveGuardHarness(guardOptions?: PeerDurableIngressGuardOptions): Promise<LiveHarness> {
	const creator = createEd25519Identity();
	const peerWriter = createEd25519Identity();
	const outsider = createEd25519Identity();
	const localPeerId = "peer-local-creator";
	const objectId = `${localPeerId}:${"a".repeat(32)}`;
	const application = createV3CanvasApplication(4, 4);
	const blueprintDigest = application.catalog.blueprintDigests[0];
	if (blueprintDigest === undefined) throw new Error("missing canvas blueprint digest");

	const exactCanonicalApplicationStateBytes = encodeCanonical({
		counters: Array.from({ length: 16 }, () => [0, 0, 0]),
		height: 4,
		version: 1,
		width: 4,
	});
	const members = [creator, peerWriter]
		.map((identity) => ({
			author: identity.author,
			finalityKey: identity.author,
			groups: ["admin", "finality", "writer"],
		}))
		.sort((left, right) => (left.author < right.author ? -1 : left.author > right.author ? 1 : 0));
	const exactCanonicalLatchedAclBytes = encodeCanonical({
		epoch: 0,
		kind: "drp-v3-latched-acl",
		members,
		objectId,
		permissionless: false,
		version: 1,
	});
	const exactCanonicalParametersCarrierBytes = encodeCanonical({
		maxDependencies: 16,
		maxEpochBytes: 8_388_608,
		maxEpochVertices: 8192,
		maxPendingBytes: 16_777_216,
		maxPendingEntries: 4096,
		maxSnapshotBytes: 268_435_456,
		snapshotChunkBytes: 131_072,
	});
	const signerSet = [{ publicKey: creator.author, signerId: creator.author }];
	const exactCanonicalSignerSetBytes = encodeCanonical(signerSet);
	const exactCanonicalProfileBytes = encodeCanonical({
		cryptoSuiteId: "ed25519-sha256-v3",
		profileId: "creator-trusted-v1",
		quorum: 1,
		signers: signerSet,
	});

	const invite = await createV3RoomCreatorInviteMaterial({
		blueprintDigest,
		exactCanonicalApplicationStateBytes,
		exactCanonicalLatchedAclBytes,
		exactCanonicalParametersCarrierBytes,
		exactCanonicalProfileBytes,
		exactCanonicalSignerSetBytes,
		objectId,
		signGenesisAnchorDigest: (digest) => Promise.resolve(creator.signDigest(digest)),
	});

	const storageObjectIdResult = parseStorageObjectId(objectId);
	if (!storageObjectIdResult.ok) throw new Error("invalid objectId");
	const tempDir = mkdtempSync(path.join(tmpdir(), "drp-peer-dos-guard-"));
	const storageNodeUrl = pathToFileURL(path.resolve(import.meta.dirname, "../../storage-node/dist/src/index.js")).href;
	const { createSqliteAheDurableStore } = (await import(storageNodeUrl)) as {
		createSqliteAheDurableStore(input: { readonly filename: string }): AheDurableStore;
	};
	const aheStore = createSqliteAheDurableStore({ filename: path.join(tempDir, "store.sqlite") });
	const trustStore = createCurrentAnchorTrustStore({
		objectId: storageObjectIdResult.value,
		pinnedGenesisAnchorDigest: invite.pinnedGenesisAnchorDigest,
		store: aheStore,
	});
	const installed = await trustStore.install({
		detachedGenesisSignature: invite.detachedGenesisSignature,
		exactCanonicalGenesisAnchorPreimageBytes: invite.exactCanonicalGenesisAnchorPreimageBytes,
		exactCanonicalProfileBytes: invite.exactCanonicalProfileBytes,
		exactCanonicalSignerSetBytes: invite.exactCanonicalSignerSetBytes,
		pinnedGenesisAnchorDigest: invite.pinnedGenesisAnchorDigest,
	});
	if (!installed.ok) throw new Error(`trust install failed: ${JSON.stringify(installed)}`);

	const prepared = await prepareV3LiveGeneration({
		authenticationProfile: "creator-only",
		catalog: application.catalog,
		detachedSignature: invite.detachedGenesisSignature,
		exactCanonicalAnchorPreimageBytes: invite.exactCanonicalGenesisAnchorPreimageBytes,
		exactCanonicalParametersCarrierBytes: invite.exactCanonicalParametersCarrierBytes,
		objectId: storageObjectIdResult.value,
		pinnedGenesisAnchorDigest: invite.pinnedGenesisAnchorDigest,
		store: aheStore,
	});
	if (!prepared.ok) throw new Error(`prepare failed: ${prepared.kind}`);

	const journalScope: LiveJournalScope = Object.freeze({
		anchorDigest: prepared.descriptor.anchorDigest,
		epoch: 0,
		objectId,
	});
	let journalSeq = 0;
	const snapshot = Object.freeze({
		kind: "v3-live-journal-snapshot-token-1" as const,
		scope: journalScope,
		highWatermark: 0,
		genesisDigest: "1".repeat(64),
		parametersDigest: prepared.descriptor.parametersDigest,
		orderedRowDigest: "2".repeat(64),
		snapshotDigest: "3".repeat(64),
	});
	const liveJournalStore: DurableLiveJournalStore = Object.freeze({
		installEpochAnchor: vi.fn(() => Promise.reject(new Error("unused"))),
		installGenesis: vi.fn(() =>
			Promise.resolve(
				Object.freeze({
					ok: true as const,
					scope: journalScope,
					parametersDigest: prepared.descriptor.parametersDigest,
					idempotent: false,
				})
			)
		),
		readiness: vi.fn(() =>
			Promise.resolve(
				Object.freeze({
					ok: true as const,
					ready: true as const,
					scope: journalScope,
					snapshot,
					rowCount: 0,
				})
			)
		),
		readPage: vi.fn(() =>
			Promise.resolve(
				Object.freeze({
					ok: true as const,
					scope: journalScope,
					snapshot,
					rows: Object.freeze([]),
					nextSequence: null,
				})
			)
		),
		appendAccepted: vi.fn((input) =>
			Promise.resolve(
				Object.freeze({
					ok: true as const,
					scope: journalScope,
					journalSequence: journalSeq++,
					vertexDigest: input.vertexDigest,
					sourceKind: input.sourceKind,
					idempotent: false,
				})
			)
		),
		readAnchorPreimage: vi.fn(() => Promise.reject(new Error("unused"))),
		readSignedAnchorEnvelope: vi.fn(() => Promise.reject(new Error("unused"))),
		importHistoricalAnchor: vi.fn(() => Promise.reject(new Error("unused"))),
		close: vi.fn(() => Promise.resolve()),
	});
	const issuanceStore: DurableIssuanceStore = Object.freeze({
		transactIssue: vi.fn(() => Promise.reject(new Error("unused"))),
		compareAndMarkOutboxPublished: vi.fn(() => Promise.resolve()),
		readIssued: vi.fn(() => Promise.resolve(null)),
		readOutboxPage: vi.fn(() => Promise.resolve([])),
		readLineage: vi.fn(() => Promise.resolve({ exhausted: false, next: 0 })),
		readSettlementPlan: vi.fn(() => Promise.resolve(null)),
		transactWriteSettlementPlan: vi.fn(() => Promise.reject(new Error("unused"))),
		close: vi.fn(() => Promise.resolve()),
	});

	const recovered = await recoverV3LiveReplica({
		capability: prepared.capability,
		exactCanonicalLatchedAclBytes: invite.exactCanonicalLatchedAclBytes,
		issuanceScope: Object.freeze({ author: creator.author, objectId }),
		issuanceStore,
		liveJournalStore,
		receiveOnly: true,
	});
	if (!recovered.ok) throw new Error(`recover failed: ${recovered.kind}: ${recovered.detail}`);

	const gossipMessages = new WeakMap<Message, string>();
	const directEvidence = new WeakMap<
		Message,
		Readonly<{
			readonly message: Readonly<{
				readonly data: Uint8Array;
				readonly objectId: string;
				readonly sender: string;
				readonly type: MessageType;
			}>;
			readonly transport: Readonly<{
				readonly kind: "authenticated-stream";
				readonly protocol: string;
				readonly sender: string;
			}>;
		}>
	>();
	const disconnectSpy = vi.fn((_peerId: string) => Promise.resolve());
	const topics = new Set<string>();
	const connectedPeers = new Set<string>(["peer-attacker", "peer-honest", "peer-flood"]);

	const networkNode = {
		peerId: localPeerId,
		start: vi.fn(() => Promise.resolve()),
		stop: vi.fn(() => Promise.resolve()),
		restart: vi.fn(() => Promise.resolve()),
		isDialable: vi.fn(() => Promise.resolve(true)),
		changeTopicScoreParams: vi.fn(),
		removeTopicScoreParams: vi.fn(),
		subscribe: vi.fn((topic: string) => {
			topics.add(topic);
		}),
		unsubscribe: vi.fn((topic: string) => {
			topics.delete(topic);
		}),
		connectToBootstraps: vi.fn(() => Promise.resolve()),
		connect: vi.fn(() => Promise.resolve()),
		disconnect: disconnectSpy,
		getPeerMultiaddrs: vi.fn(() => Promise.resolve([])),
		getBootstrapNodes: vi.fn(() => []),
		getSubscribedTopics: vi.fn(() => [...topics]),
		getMultiaddrs: vi.fn(() => ["/ip4/127.0.0.1/tcp/1"]),
		getAllPeers: vi.fn(() => [...connectedPeers]),
		getGroupPeers: vi.fn(() => [...connectedPeers]),
		broadcastMessage: vi.fn(() => Promise.resolve()),
		sendMessage: vi.fn(() => Promise.resolve()),
		sendMessageToRandomPeer: vi.fn(() => Promise.resolve()),
		sendGroupMessage: vi.fn(() => Promise.resolve()),
		subscribeToMessageQueue: vi.fn(),
		onGroupPeerChange: vi.fn((): (() => void) => () => undefined),
		publishMessage: vi.fn(() => Promise.resolve(true)),
		gossipTopicFor: vi.fn((message: Message) => gossipMessages.get(message)),
		claimIngressEvidence: vi.fn((message: Message) => {
			const found = directEvidence.get(message);
			directEvidence.delete(message);
			return found;
		}),
	} as unknown as DRPNetworkNode;

	const ephemeralAdapter = {
		close: vi.fn(),
		openAuthorized: vi.fn(),
	} as unknown as NodeEphemeralAdapter;

	const roomNetwork = new NodeRoomNetworkAdapter(
		networkNode,
		ephemeralAdapter,
		guardOptions === undefined ? undefined : { peerIngressGuard: guardOptions }
	);
	const roomPort = roomNetwork.open(
		objectId,
		localPeerId,
		() => Promise.resolve(),
		() => undefined
	);

	const messageQueueManager = new MessageQueueManager<Message>({});
	const admittedDigests: string[] = [];
	const activated = activateV3LivePlane({
		capability: recovered.capability,
		messageQueueManager,
		networkNode,
		onAdmittedVertex: (delivery) => {
			admittedDigests.push(lowerHex(delivery.vertex.digest));
		},
	});
	if (!activated.ok) throw new Error(`activate failed: ${activated.kind}`);
	const handle = activated.handle;

	roomPort.setIngressHandler(
		handle.topic,
		(message) => {
			routeV3Ingress(networkNode, message);
		},
		(message) => {
			routeV3RetainedIngress(handle, message);
		}
	);

	const controlId = [...topics].find((topic) => topic.startsWith("/ts-drp/room-history/1/"));
	if (controlId === undefined) throw new Error("missing room control topic");

	const sendGossip = (senderPeerId: string, wireBytes: Uint8Array): boolean => {
		const message = Message.create({
			data: wireBytes.slice(),
			objectId: handle.topic,
			sender: senderPeerId,
			type: MessageType.MESSAGE_TYPE_V3_ENVELOPE,
		});
		gossipMessages.set(message, handle.topic);
		return routeV3Ingress(networkNode, message);
	};

	const sendDirectEnvelope = (senderPeerId: string, wireBytes: Uint8Array): boolean => {
		const message = Message.create({
			data: wireBytes.slice(),
			objectId: handle.topic,
			sender: senderPeerId,
			type: MessageType.MESSAGE_TYPE_V3_ENVELOPE,
		});
		directEvidence.set(
			message,
			Object.freeze({
				message: Object.freeze({
					data: message.data.slice(),
					objectId: message.objectId,
					sender: senderPeerId,
					type: message.type,
				}),
				transport: Object.freeze({
					kind: "authenticated-stream" as const,
					protocol: DRP_MESSAGE_PROTOCOL,
					sender: senderPeerId,
				}),
			})
		);
		return roomNetwork.route(message);
	};

	const sendSvDeltaBatch = (senderPeerId: string, envelopes: readonly Uint8Array[]): boolean => {
		const data = encodeAuthorSvDeltaBatch({
			version: AUTHOR_SV_V2_VERSION,
			epochAnchorDigest: prepared.descriptor.anchorDigest,
			batchIndex: 0,
			hasMore: false,
			envelopes,
		});
		const message = Message.create({
			data,
			objectId: controlId,
			sender: senderPeerId,
			type: MessageType.MESSAGE_TYPE_CUSTOM,
		});
		directEvidence.set(
			message,
			Object.freeze({
				message: Object.freeze({
					data: message.data.slice(),
					objectId: controlId,
					sender: senderPeerId,
					type: message.type,
				}),
				transport: Object.freeze({
					kind: "authenticated-stream" as const,
					protocol: DRP_MESSAGE_PROTOCOL,
					sender: senderPeerId,
				}),
			})
		);
		return roomNetwork.route(message);
	};

	const waitSettled = async (): Promise<void> => {
		for (let turn = 0; turn < 80; turn += 1) {
			await new Promise((resolve) => setTimeout(resolve, 10));
			if (v3PlaneIngressSettled(handle)) {
				// One more host turn for any trailing queue drains.
				await new Promise((resolve) => setTimeout(resolve, 10));
				if (v3PlaneIngressSettled(handle)) return;
			}
		}
		throw new Error("live plane ingress did not settle in time");
	};

	const close = async (): Promise<void> => {
		await roomPort.close();
		await deactivateV3LivePlaneJoined(handle);
		await aheStore.close();
		rmSync(tempDir, { force: true, recursive: true });
	};

	return {
		objectId,
		anchorDigest: prepared.descriptor.anchorDigest,
		topic: handle.topic,
		localPeerId,
		creator,
		peerWriter,
		outsider,
		networkNode,
		disconnectSpy,
		roomNetwork,
		roomPort,
		handle,
		admittedDigests,
		sendGossip,
		sendDirectEnvelope,
		sendSvDeltaBatch,
		waitSettled,
		close,
	};
}

describe("PeerDurableIngressGuard unit tests", () => {
	it("enforces bounded LRU memory under PeerID rotation floods", () => {
		let nowMs = 1_000;
		const guard = new PeerDurableIngressGuard({
			maxTrackedPeers: 64,
			now: (): number => nowMs,
		});

		// Keep "peer-hot" warm while rotating 500 distinct attacker PeerIDs.
		expect(guard.allowVertex("peer-hot").allowed).toBe(true);
		for (let i = 0; i < 500; i += 1) {
			nowMs += 1;
			expect(guard.allowVertex(`rotated-peer-${i}`).allowed).toBe(true);
			if (i % 32 === 0) {
				expect(guard.allowVertex("peer-hot").allowed).toBe(true);
			}
		}

		const diag = guard.diagnostics();
		expect(diag.trackedPeers).toBe(64);
		expect(diag.maxTrackedPeers).toBe(64);
		expect(diag.evictedPeers).toBe(501 - 64);

		// Confirm "peer-hot" survived LRU eviction while early rotated peers were evicted.
		guard.recordStrike("peer-hot", "forged-signature");
		expect(guard.peerStrikes("peer-hot")).toBe(1);
		expect(guard.diagnostics().trackedPeers).toBe(64);
	});

	it("allows legitimate catch-up bursts under token bucket while shedding single-peer floods", () => {
		let nowMs = 10_000;
		const disconnects: Array<{ peerId: string; reason: PeerIngressStrikeReason }> = [];
		const guard = new PeerDurableIngressGuard({
			burstCapacity: 256,
			refillPerSecond: 100,
			disconnectPeer: (peerId, reason): void => {
				disconnects.push({ peerId, reason });
			},
			now: (): number => nowMs,
		});

		// Legitimate 256-vertex catch-up burst succeeds completely.
		for (let i = 0; i < 256; i += 1) {
			expect(guard.allowVertex("peer-sync").allowed).toBe(true);
		}
		// Excess single-peer flood is cleanly shed without disconnecting honest peers by default.
		for (let i = 0; i < 50; i += 1) {
			const res = guard.allowVertex("peer-sync");
			expect(res.allowed).toBe(false);
			if (!res.allowed) expect(res.disconnected).toBe(false);
		}
		// Independent peer still has its full burst capacity.
		expect(guard.allowVertex("peer-other").allowed).toBe(true);

		// Advance clock by 500ms -> refills 50 tokens for peer-sync.
		nowMs += 500;
		for (let i = 0; i < 50; i += 1) {
			expect(guard.allowVertex("peer-sync").allowed).toBe(true);
		}
		expect(guard.allowVertex("peer-sync").allowed).toBe(false);
		expect(disconnects).toHaveLength(0);

		const diag = guard.diagnostics();
		expect(diag.allowedVertices).toBe(256 + 1 + 50);
		expect(diag.rateLimitedVertices).toBe(51);
	});

	it("supports optional sustained rate-limit disconnect when configured", () => {
		const disconnects: Array<{ peerId: string; reason: PeerIngressStrikeReason }> = [];
		const guard = new PeerDurableIngressGuard({
			burstCapacity: 4,
			refillPerSecond: 0,
			disconnectAfterRateLimitDrops: 3,
			disconnectPeer: (peerId, reason): void => {
				disconnects.push({ peerId, reason });
			},
		});

		for (let i = 0; i < 4; i += 1) expect(guard.allowVertex("peer-flooder").allowed).toBe(true);
		expect(guard.allowVertex("peer-flooder")).toEqual({ allowed: false, reason: "rate-limited", disconnected: false });
		expect(guard.allowVertex("peer-flooder")).toEqual({ allowed: false, reason: "rate-limited", disconnected: false });
		expect(guard.allowVertex("peer-flooder")).toEqual({ allowed: false, reason: "rate-limited", disconnected: true });
		expect(disconnects).toEqual([{ peerId: "peer-flooder", reason: "rate-limit-abuse" }]);
	});

	it("accumulates strikes, expires old strikes past decay window, and disconnects on threshold or equivocation", () => {
		let nowMs = 50_000;
		const disconnects: Array<{ peerId: string; reason: PeerIngressStrikeReason }> = [];
		const guard = new PeerDurableIngressGuard({
			strikeThreshold: 5,
			strikeDecayWindowMs: 60_000,
			localPeerId: "peer-self",
			disconnectPeer: (peerId, reason): void => {
				disconnects.push({ peerId, reason });
			},
			now: (): number => nowMs,
		});

		// Local peer is never struck or disconnected.
		for (let i = 0; i < 10; i += 1) {
			expect(guard.recordStrike("peer-self", "forged-signature").disconnected).toBe(false);
		}
		expect(disconnects).toHaveLength(0);

		// 4 strikes within window do not disconnect.
		for (let i = 0; i < 4; i += 1) {
			const outcome = guard.recordStrike("peer-flaky", "forged-signature");
			expect(outcome.disconnected).toBe(false);
			expect(outcome.strikes).toBe(i + 1);
		}
		// Advance past strikeDecayWindowMs -> previous 4 strikes expire.
		nowMs += 60_000;
		const afterDecay = guard.recordStrike("peer-flaky", "forged-signature");
		expect(afterDecay.strikes).toBe(1);
		expect(afterDecay.disconnected).toBe(false);
		expect(disconnects).toHaveLength(0);

		// Equivocation proof triggers immediate disconnect (weight === strikeThreshold).
		const eqOutcome = guard.recordStrike("peer-equivocator", "equivocation-proof");
		expect(eqOutcome.disconnected).toBe(true);
		expect(disconnects).toEqual([{ peerId: "peer-equivocator", reason: "equivocation-proof" }]);
	});

	it("classifies malicious violations vs benign epoch races cleanly", () => {
		const validAnchor = "a".repeat(64);
		const priorAnchor = "b".repeat(64);
		const futureAnchor = "c".repeat(64);
		const depDigest = "d".repeat(64);
		const goodSig = new Uint8Array(64).fill(7);

		const makePreimage = (overrides: Record<string, unknown> = {}): Uint8Array =>
			encodeCanonical({
				anchor: validAnchor,
				author: "author-1",
				authorSequence: 0,
				dependencies: [depDigest],
				epoch: 2,
				kind: "drp-vertex",
				logicalTime: 1,
				objectId: "room-1",
				operation: { action: "paint" },
				protocolMajor: 3,
				...overrides,
			});

		// Benign stale/prior epoch -> undefined (NEVER strike).
		expect(
			classifyInvalidDurableVertex({
				preimageBytes: makePreimage({ epoch: 1, anchor: priorAnchor }),
				signature: goodSig,
				expectedObjectId: "room-1",
				expectedEpoch: 2,
				expectedAnchorDigest: validAnchor,
				extractReason: "not-authenticated",
				isAuthorizedAuthor: () => true,
			})
		).toBeUndefined();

		// Benign future epoch not yet adopted -> undefined (NEVER strike).
		expect(
			classifyInvalidDurableVertex({
				preimageBytes: makePreimage({ epoch: 3, anchor: futureAnchor }),
				signature: goodSig,
				expectedObjectId: "room-1",
				expectedEpoch: 2,
				expectedAnchorDigest: validAnchor,
				extractReason: "not-authenticated",
				isAuthorizedAuthor: () => true,
			})
		).toBeUndefined();

		// Forged signature (valid preimage, current epoch/anchor, authorized author) -> forged-signature.
		expect(
			classifyInvalidDurableVertex({
				preimageBytes: makePreimage(),
				signature: goodSig,
				expectedObjectId: "room-1",
				expectedEpoch: 2,
				expectedAnchorDigest: validAnchor,
				extractReason: "not-authenticated",
				isAuthorizedAuthor: (author) => author === "author-1",
			})
		).toBe("forged-signature");

		// Unauthorized author in current epoch -> unauthorized-author.
		expect(
			classifyInvalidDurableVertex({
				preimageBytes: makePreimage({ author: "rogue-author" }),
				signature: goodSig,
				expectedObjectId: "room-1",
				expectedEpoch: 2,
				expectedAnchorDigest: validAnchor,
				extractReason: "not-authenticated",
				isAuthorizedAuthor: (author) => author === "author-1",
			})
		).toBe("unauthorized-author");

		// Wrong objectId / wrong protocolMajor -> wrong-scope-binding.
		expect(
			classifyInvalidDurableVertex({
				preimageBytes: makePreimage({ objectId: "other-room" }),
				signature: goodSig,
				expectedObjectId: "room-1",
				expectedEpoch: 2,
				expectedAnchorDigest: validAnchor,
				extractReason: "not-authenticated",
				isAuthorizedAuthor: () => true,
			})
		).toBe("wrong-scope-binding");

		expect(
			classifyInvalidDurableVertex({
				preimageBytes: makePreimage({ protocolMajor: 2 }),
				signature: goodSig,
				expectedObjectId: "room-1",
				expectedEpoch: 2,
				expectedAnchorDigest: validAnchor,
				extractReason: "not-authenticated",
				isAuthorizedAuthor: () => true,
			})
		).toBe("wrong-scope-binding");

		// Malformed canonical bytes -> malformed-preimage.
		expect(
			classifyInvalidDurableVertex({
				preimageBytes: Uint8Array.of(0xff, 0x00, 0xfe),
				signature: goodSig,
				expectedObjectId: "room-1",
				expectedEpoch: 2,
				expectedAnchorDigest: validAnchor,
				extractReason: "not-authenticated",
				isAuthorizedAuthor: () => true,
			})
		).toBe("malformed-preimage");

		// Bad signature length -> forged-signature.
		expect(
			classifyInvalidDurableVertex({
				preimageBytes: makePreimage(),
				signature: new Uint8Array(12),
				expectedObjectId: "room-1",
				expectedEpoch: 2,
				expectedAnchorDigest: validAnchor,
				extractReason: "not-authenticated",
				isAuthorizedAuthor: () => true,
			})
		).toBe("forged-signature");

		// Blueprint schema rejection -> schema-violation.
		expect(
			classifyInvalidDurableVertex({
				preimageBytes: makePreimage(),
				signature: goodSig,
				expectedObjectId: "room-1",
				expectedEpoch: 2,
				expectedAnchorDigest: validAnchor,
				extractReason: "admission-rejected",
				isAuthorizedAuthor: () => true,
			})
		).toBe("schema-violation");
	});
});

describe("Live v3-live + room-network Per-Peer DoS Guard integration", () => {
	it("auto-disconnects a peer flooding forged-signature vertices over gossip and direct ingress", async () => {
		const harness = await createLiveGuardHarness({
			strikeThreshold: 5,
			strikeDecayWindowMs: 60_000,
		});
		try {
			// Craft 5 forged-signature durable vertices attributed to authenticated remote peer "peer-attacker".
			for (let seq = 0; seq < 5; seq += 1) {
				const vertex = encodeSignedVertex({
					anchor: harness.anchorDigest,
					author: harness.peerWriter.author,
					authorSequence: seq,
					dependencies: [harness.anchorDigest],
					epoch: 0,
					logicalTime: seq + 1,
					objectId: harness.objectId,
					operation: paintOperation(seq % 4, 0, `forged-${seq}`),
					signDigest: () => new Uint8Array(64).fill(seq + 1), // forged Ed25519 signature
				});
				if (seq % 2 === 0) {
					expect(harness.sendGossip("peer-attacker", vertex.wireBytes)).toBe(true);
				} else {
					expect(harness.sendDirectEnvelope("peer-attacker", vertex.wireBytes)).toBe(true);
				}
			}
			await harness.waitSettled();

			expect(harness.admittedDigests).toHaveLength(0);
			expect(harness.disconnectSpy).toHaveBeenCalledTimes(1);
			expect(harness.disconnectSpy).toHaveBeenCalledWith("peer-attacker");

			const diag = harness.roomNetwork.readPeerIngressGuardDiagnostics(harness.objectId);
			expect(diag).toBeDefined();
			expect(diag?.totalStrikes).toBe(5);
			expect(diag?.strikesByReason["forged-signature"]).toBe(5);
			expect(diag?.disconnectsTriggered).toBe(1);
			expect(diag?.disconnectsByReason["forged-signature"]).toBe(1);
		} finally {
			await harness.close();
		}
	});

	it("auto-disconnects a peer replaying malformed V3Envelopes, unauthorized authors, or cached forged copies", async () => {
		const harness = await createLiveGuardHarness({
			strikeThreshold: 3,
			strikeDecayWindowMs: 60_000,
		});
		try {
			// 1. Malformed V3Envelope bytes (invalid protobuf) x3 -> disconnect "peer-malformed".
			for (let i = 0; i < 3; i += 1) {
				harness.sendGossip("peer-malformed", Uint8Array.of(0xff, 0xff, 0xff, i));
			}
			// 2. Unauthorized author vertex replayed 3 times (hits finalIngressVerdicts cache on copies 2 & 3!) -> disconnect "peer-rogue".
			const rogueVertex = encodeSignedVertex({
				anchor: harness.anchorDigest,
				author: harness.outsider.author,
				authorSequence: 0,
				dependencies: [harness.anchorDigest],
				epoch: 0,
				logicalTime: 1,
				objectId: harness.objectId,
				operation: paintOperation(0, 0, "rogue-0"),
				signDigest: (digest) => harness.outsider.signDigest(digest),
			});
			for (let i = 0; i < 3; i += 1) {
				harness.sendDirectEnvelope("peer-rogue", rogueVertex.wireBytes);
			}
			// 3. Wrong objectId binding x3 -> disconnect "peer-wrong-room".
			for (let i = 0; i < 3; i += 1) {
				const wrongRoom = encodeSignedVertex({
					anchor: harness.anchorDigest,
					author: harness.peerWriter.author,
					authorSequence: i,
					dependencies: [harness.anchorDigest],
					epoch: 0,
					logicalTime: i + 1,
					objectId: "other-creator:other-room",
					operation: paintOperation(0, 0, `wrong-room-${i}`),
					signDigest: (digest) => harness.peerWriter.signDigest(digest),
				});
				harness.sendGossip("peer-wrong-room", wrongRoom.wireBytes);
			}
			await harness.waitSettled();

			expect(harness.disconnectSpy).toHaveBeenCalledTimes(3);
			expect(harness.disconnectSpy).toHaveBeenCalledWith("peer-malformed");
			expect(harness.disconnectSpy).toHaveBeenCalledWith("peer-rogue");
			expect(harness.disconnectSpy).toHaveBeenCalledWith("peer-wrong-room");

			const diag = harness.roomPort.readPeerIngressGuardDiagnostics?.();
			expect(diag?.strikesByReason["malformed-envelope"]).toBe(3);
			expect(diag?.strikesByReason["unauthorized-author"]).toBe(3);
			expect(diag?.strikesByReason["wrong-scope-binding"]).toBe(3);
			expect(diag?.disconnectsTriggered).toBe(3);
		} finally {
			await harness.close();
		}
	});

	it("NEVER accumulates strikes or disconnects honest peers on duplicates, future/stale epochs, or missing dependencies", async () => {
		const harness = await createLiveGuardHarness({
			strikeThreshold: 3,
			strikeDecayWindowMs: 60_000,
		});
		try {
			// 1. Valid parent vertex + 10 duplicate deliveries of the exact same vertex.
			const parent = encodeSignedVertex({
				anchor: harness.anchorDigest,
				author: harness.peerWriter.author,
				authorSequence: 0,
				dependencies: [harness.anchorDigest],
				epoch: 0,
				logicalTime: 1,
				objectId: harness.objectId,
				operation: paintOperation(0, 0, "honest-parent"),
				signDigest: (digest) => harness.peerWriter.signDigest(digest),
			});
			// 2. Out-of-order child arriving BEFORE its parent is installed (missing causal dependency).
			const child = encodeSignedVertex({
				anchor: harness.anchorDigest,
				author: harness.peerWriter.author,
				authorSequence: 1,
				dependencies: [parent.digestHex],
				epoch: 0,
				logicalTime: 2,
				objectId: harness.objectId,
				operation: paintOperation(1, 0, "honest-child"),
				signDigest: (digest) => harness.peerWriter.signDigest(digest),
			});
			// Send child FIRST (missing dependency!), then multiple copies of child, before parent.
			for (let i = 0; i < 6; i += 1) {
				harness.sendGossip("peer-honest", child.wireBytes);
			}
			// 3. Future-epoch vertices (epoch: 1 with next epoch's anchor before this node adopted epoch 1).
			const futureAnchor = "f".repeat(64);
			for (let i = 0; i < 10; i += 1) {
				const futureEpochVertex = encodeSignedVertex({
					anchor: futureAnchor,
					author: harness.peerWriter.author,
					authorSequence: i,
					dependencies: [futureAnchor],
					epoch: 1,
					logicalTime: 100 + i,
					objectId: harness.objectId,
					operation: paintOperation(0, 1, `future-epoch-${i}`),
					signDigest: (digest) => harness.peerWriter.signDigest(digest),
				});
				harness.sendGossip("peer-honest", futureEpochVertex.wireBytes);
			}
			await harness.waitSettled();
			// Now deliver parent + 10 duplicate copies of parent -> both parent and held child admit!
			for (let i = 0; i < 10; i += 1) {
				harness.sendDirectEnvelope("peer-honest", parent.wireBytes);
			}
			await harness.waitSettled();

			expect(harness.admittedDigests).toEqual([parent.digestHex, child.digestHex]);
			expect(harness.disconnectSpy).not.toHaveBeenCalled();

			const diag = harness.roomNetwork.readPeerIngressGuardDiagnostics(harness.objectId);
			expect(diag?.totalStrikes).toBe(0);
			expect(diag?.disconnectsTriggered).toBe(0);
		} finally {
			await harness.close();
		}
	});

	it("sheds unbounded single-peer floods across gossip, direct stream, and SV v2 delta batches without double-charging", async () => {
		const harness = await createLiveGuardHarness({
			burstCapacity: 20,
			refillPerSecond: 0,
			strikeThreshold: 50,
		});
		try {
			// Build 25 valid distinct vertices (all depending on anchor so each can be checked cleanly).
			const vertices = Array.from({ length: 25 }, (_, i) =>
				encodeSignedVertex({
					anchor: harness.anchorDigest,
					author: harness.peerWriter.author,
					authorSequence: i,
					dependencies: [harness.anchorDigest],
					epoch: 0,
					logicalTime: i + 1,
					objectId: harness.objectId,
					operation: paintOperation(i % 4, Math.floor(i / 4) % 4, `burst-${i}`),
					signDigest: (digest) => harness.peerWriter.signDigest(digest),
				})
			);

			// Send 10 via direct stream + 10 via SV v2 delta batch (exact 20 = burstCapacity, proves ZERO double-charge!)
			for (const vertex of vertices.slice(0, 10)) {
				harness.sendDirectEnvelope("peer-flood", vertex.wireBytes);
			}
			harness.sendSvDeltaBatch(
				"peer-flood",
				vertices.slice(10, 20).map((vertex) => vertex.wireBytes)
			);
			// Send 5 more via gossip -> all 5 must be shed by the shared per-peer token bucket!
			for (const vertex of vertices.slice(20, 25)) {
				harness.sendGossip("peer-flood", vertex.wireBytes);
			}
			await harness.waitSettled();

			const diag = harness.roomNetwork.readPeerIngressGuardDiagnostics(harness.objectId);
			expect(diag?.allowedVertices).toBe(20);
			expect(diag?.rateLimitedVertices).toBe(5);
			expect(diag?.totalStrikes).toBe(0);
			expect(harness.disconnectSpy).not.toHaveBeenCalled();
			expect(harness.admittedDigests).toHaveLength(20);
		} finally {
			await harness.close();
		}
	});

	it("default guard configuration admits a full 1024-vertex R10 epoch catch-up burst cleanly and unbinds on room close", async () => {
		const harness = await createLiveGuardHarness();
		try {
			const guard = getPeerDurableIngressGuard(harness.networkNode, harness.topic);
			expect(guard).toBeDefined();
			expect(guard?.burstCapacity).toBe(DEFAULT_PEER_INGRESS_GUARD_OPTIONS.burstCapacity);
			expect(guard?.maxTrackedPeers).toBe(DEFAULT_PEER_INGRESS_GUARD_OPTIONS.maxTrackedPeers);

			// Simulate a 1,024-vertex single-peer catch-up burst against the live room guard.
			for (let i = 0; i < 1024; i += 1) {
				expect(guard?.allowVertex("peer-catchup").allowed).toBe(true);
			}
			expect(guard?.diagnostics().allowedVertices).toBe(1024);
			expect(guard?.diagnostics().rateLimitedVertices).toBe(0);
		} finally {
			await harness.close();
		}
		// Closing the room cleanly unbinds the guard from (networkNode, topic).
		expect(getPeerDurableIngressGuard(harness.networkNode, harness.topic)).toBeUndefined();
	});
});
