/* eslint-disable @typescript-eslint/explicit-function-return-type -- Wave 4 Item #5 real 128/256-writer sharded R10 & injected WAN chaos suite. */
import { ed25519 } from "@noble/curves/ed25519.js";
import { decodeCanonical, encodeCanonical, hashDomain } from "@ts-drp/canonical";
import {
	computeEphemeralContextTag,
	createEphemeralChannel,
	type DeliveredEphemeralFrame,
	EPHEMERAL_COMPACT_WIRE_VERSION,
	type EphemeralIngress,
	inspectEphemeralDeliveryClass,
} from "@ts-drp/ephemeral";
import { createRecoverableFinalitySigner } from "@ts-drp/keychain/finality";
import { type CertifiedAnchorTrust, installCertifiedAnchorTrustRoot } from "@ts-drp/protocol-v3";
import { openSealAuthority, verifySealQC } from "@ts-drp/protocol-v3/seal";
import { Message, MessageType } from "@ts-drp/types";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { performance } from "node:perf_hooks";
import { afterEach, describe, expect, it, vi } from "vitest";

import { fakeNetwork } from "./fixtures/phase-4b-v3/live-snapshot.js";
import { NodeEphemeralAdapter } from "../packages/node/src/ephemeral.js";
import {
	AUTHOR_SV_V2_DELTA_PREFIX,
	AUTHOR_SV_V2_PREFIX,
	type AuthorSvVertexEntry,
	buildAuthorSequenceVector,
	diffAuthorSequenceVector,
	DRP_ROOM_HISTORY_SV_V2_PROTOCOL,
	encodeAuthorSequenceVector,
	encodeAuthorSvDeltaBatch,
} from "../packages/node/src/internal/author-sequence-vector.js";
import {
	createWanChaosByteBus,
	createWanChaosEngine,
	createWanChaosMultiSignerMesh,
	type WanChaosEngine,
} from "../packages/node/src/internal/wan-chaos-harness.js";
import {
	createMultiSignerCloseCoordinator,
	type MultiSignerCloseCoordinatorHandle,
	type MultiSignerProfileId,
} from "../packages/node/src/multisigner-close.js";
import {
	type NodeRoomAuthorSequenceVectorProvider,
	NodeRoomNetworkAdapter,
	type NodeRoomNetworkPort,
} from "../packages/node/src/room-network.js";
import { openNodeSealVoteStore } from "../packages/storage-node/src/seal-vote.js";
import {
	evaluateR10Report,
	partitionWriterIndices,
	R10_ABSOLUTE_HEAP_LIMIT_BYTES,
	R10_CI_SLOPE_LIMIT_BYTES,
	R10_DISPLACED_PER_EPOCH,
	R10_MAINTENANCE_PROOF_LIMIT_BYTES,
	R10_OFFLINE_COHORT_SIZE,
	R10_ORDINARY_PROOF_LIMIT_BYTES,
	R10_SUPPORTED_WRITERS,
	r10SemanticDigest,
	runR10Sharded,
	runR10Subprocess,
} from "../scripts/production-hardening/phase-6c-r-64writer-endurance.mjs";

const TEXT_ENCODER = new TextEncoder();
const ZERO_DIGEST = "0".repeat(64);
const BFT_PARAMETERS = Object.freeze({
	maxDependencies: 32,
	maxEpochBytes: 1_048_576,
	maxEpochVertices: 1024,
	maxPendingBytes: 8_388_608,
	maxPendingEntries: 4096,
	maxSnapshotBytes: 16_777_216,
	snapshotChunkBytes: 65_536,
});
const BFT_PARAMETERS_BYTES = encodeCanonical(BFT_PARAMETERS);
const BFT_AVAILABILITY_POLICY_BYTES = encodeCanonical({
	kind: "drp-availability-policy",
	minLocalCopies: 1,
	minMirrors: 0,
	minRollbackGenerations: 2,
	protocolMajor: 3,
});

function shaHex(label: string): string {
	return createHash("sha256").update(TEXT_ENCODER.encode(label)).digest("hex");
}

function hex(bytes: Uint8Array): string {
	return Buffer.from(bytes).toString("hex");
}

function requireDefined<T>(value: T | null | undefined, label = "value"): T {
	if (value === null || value === undefined) {
		throw new Error(`Expected ${label} to be defined`);
	}
	return value;
}

function sleep(ms: number): Promise<void> {
	return new Promise((resolve) => setTimeout(resolve, ms));
}

async function eventually(predicate: () => boolean, timeoutMs: number, intervalMs = 15): Promise<boolean> {
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		if (predicate()) return true;
		await sleep(intervalMs);
	}
	return predicate();
}

function isProcessAlive(pid: number): boolean {
	try {
		process.kill(pid, 0);
		return true;
	} catch {
		return false;
	}
}

interface TestKeyPair {
	readonly id: string;
	readonly publicKey: Uint8Array;
	readonly publicKeyHex: string;
	readonly seed: Uint8Array;
}

function deterministicKeyPair(id: string, byteFill: number): TestKeyPair {
	const seed = new Uint8Array(32);
	for (let index = 0; index < 32; index++) {
		seed[index] = (byteFill * 31 + index * 17 + 7) & 0xff;
	}
	const publicKey = ed25519.getPublicKey(seed);
	return Object.freeze({
		id,
		publicKey,
		publicKeyHex: hex(publicKey),
		seed,
	});
}

function buildCertifiedGenesis(
	input: Readonly<{
		readonly objectId: string;
		readonly profileId: MultiSignerProfileId;
		readonly quorum: number;
		readonly signers: readonly TestKeyPair[];
	}>
): Readonly<{
	readonly anchorDigest: string;
	readonly installInput: Readonly<{
		readonly exactCanonicalCertifiedGenesisCertificateBytes: Uint8Array;
		readonly exactCanonicalGenesisAnchorPreimageBytes: Uint8Array;
		readonly exactCanonicalProfileBytes: Uint8Array;
		readonly exactCanonicalSignerSetBytes: Uint8Array;
		readonly pinnedGenesisAnchorDigest: string;
	}>;
	readonly trust: CertifiedAnchorTrust;
}> {
	const sortedSigners = [...input.signers].sort((left, right) =>
		Buffer.compare(Buffer.from(left.id, "utf8"), Buffer.from(right.id, "utf8"))
	);
	const signerSet = sortedSigners.map((entry) =>
		Object.freeze({
			publicKey: entry.publicKeyHex,
			signerId: entry.id,
		})
	);
	const exactCanonicalSignerSetBytes = encodeCanonical(signerSet);
	const profile = {
		cryptoSuiteId: "ed25519-seal-v3",
		profileId: input.profileId,
		quorum: input.quorum,
		signers: signerSet,
	};
	const exactCanonicalProfileBytes = encodeCanonical(profile);
	const emptySnapshotBytes = encodeCanonical({
		authorSequences: {},
		kind: "drp-multisigner-state-snapshot-v1",
		state: {},
	});
	const anchor = {
		aclDigest: "2".repeat(64),
		archiveIndexRoot: "3".repeat(64),
		blueprintDigest: "4".repeat(64),
		cryptoSuiteId: "ed25519-sha256-v3",
		cutDigest: ZERO_DIGEST,
		epoch: 0,
		historyRoot: "5".repeat(64),
		historySize: 0,
		kind: "drp-epoch-anchor",
		objectId: input.objectId,
		parametersDigest: hex(hashDomain("ts-drp/parameters/v3", BFT_PARAMETERS_BYTES)),
		previousAnchor: ZERO_DIGEST,
		profileDigest: hex(hashDomain("ts-drp/profile/v3", exactCanonicalProfileBytes)),
		protocolMajor: 3,
		signerSetDigest: hex(hashDomain("ts-drp/signer-set/v3", exactCanonicalSignerSetBytes)),
		stateDigest: hex(hashDomain("ts-drp/state/v3", emptySnapshotBytes)),
	};
	const exactCanonicalGenesisAnchorPreimageBytes = encodeCanonical(anchor);
	const anchorDigestBytes = hashDomain("ts-drp/epoch-anchor/v3", exactCanonicalGenesisAnchorPreimageBytes);
	const anchorDigest = hex(anchorDigestBytes);
	const certificate = {
		genesisAnchorDigest: anchorDigest,
		kind: "drp-certified-genesis-certificate",
		profileDigest: anchor.profileDigest,
		signatures: sortedSigners.map((entry) => ({
			publicKey: entry.publicKeyHex,
			signature: ed25519.sign(anchorDigestBytes, entry.seed),
			signerId: entry.id,
		})),
		signerSetDigest: anchor.signerSetDigest,
		version: 1,
	};
	const installInput = Object.freeze({
		exactCanonicalCertifiedGenesisCertificateBytes: encodeCanonical(certificate),
		exactCanonicalGenesisAnchorPreimageBytes,
		exactCanonicalProfileBytes,
		exactCanonicalSignerSetBytes,
		pinnedGenesisAnchorDigest: anchorDigest,
	});
	const installed = installCertifiedAnchorTrustRoot(installInput);
	if (!installed.ok) {
		throw new Error(`certified genesis install failed: ${installed.reason}`);
	}
	return Object.freeze({
		anchorDigest,
		installInput,
		trust: installed.trust,
	});
}

function makeSignedSvEnvelope(
	authorKey: TestKeyPair,
	seq: number,
	anchor: string,
	tamperSignature = false
): AuthorSvVertexEntry {
	const preimageBytes = encodeCanonical({
		anchor,
		author: authorKey.publicKeyHex,
		authorSequence: seq,
		op: { action: "set", seq },
	});
	const digestBytes = hashDomain("ts-drp/vertex/v3", preimageBytes);
	const digest = hex(digestBytes);
	const signature = ed25519.sign(digestBytes, authorKey.seed);
	if (tamperSignature) {
		signature[0] = (signature[0] ?? 0) ^ 0xff;
	}
	const payload = encodeCanonical({
		preimageBytes,
		signature,
	});
	return Object.freeze({
		author: authorKey.publicKeyHex,
		authorSequence: seq,
		digest,
		envelopeBytes: payload,
	});
}

describe("Wave 4 Item #5: Deterministic WAN Chaos Harness + Real 128/256-Writer Sharded R10 Endurance", () => {
	const tempDirs: string[] = [];
	const closers: (() => Promise<void> | void)[] = [];

	afterEach(async () => {
		while (closers.length > 0) {
			const close = closers.pop();
			if (close !== undefined) await Promise.resolve(close()).catch(() => undefined);
		}
		while (tempDirs.length > 0) {
			const dir = tempDirs.pop();
			if (dir !== undefined) rmSync(dir, { force: true, recursive: true });
		}
	});

	it("validates WAN chaos harness config bounds and deterministic reproducibility", () => {
		expect(() =>
			createWanChaosEngine({
				duplicateRate: 0,
				maxRttMs: 50,
				minRttMs: 100,
				packetLossRate: 0,
				reorderRate: 0,
				seed: 1,
			})
		).toThrow("WAN_CHAOS_RTT_RANGE_INVALID");
		expect(() =>
			createWanChaosEngine({
				duplicateRate: 0,
				maxRttMs: 100,
				minRttMs: 50,
				packetLossRate: 1.5,
				reorderRate: 0,
				seed: 1,
			})
		).toThrow("WAN_CHAOS_INVALID_PACKET_LOSS_RATE");
		for (const badSeed of [Number.NaN, Number.POSITIVE_INFINITY, -1, 1.5, 0x1_0000_0000]) {
			expect(() =>
				createWanChaosEngine({
					duplicateRate: 0,
					maxRttMs: 100,
					minRttMs: 50,
					packetLossRate: 0,
					reorderRate: 0,
					seed: badSeed,
				})
			).toThrow("WAN_CHAOS_INVALID_SEED");
		}

		const a = createWanChaosEngine({
			duplicateRate: 0.1,
			maxRttMs: 120,
			minRttMs: 80,
			packetLossRate: 0.05,
			reorderRate: 0.25,
			seed: 0x14d999,
		});
		const b = createWanChaosEngine({
			duplicateRate: 0.1,
			maxRttMs: 120,
			minRttMs: 80,
			packetLossRate: 0.05,
			reorderRate: 0.25,
			seed: 0x14d999,
		});
		closers.push(
			() => a.close(),
			() => b.close()
		);
		const seqA = Array.from({ length: 16 }, () => a.nextRandom());
		const seqB = Array.from({ length: 16 }, () => b.nextRandom());
		expect(seqA).toEqual(seqB);
	});

	it("defensively isolates Node Buffer payloads from post-send caller mutations and duplicate aliasing", async () => {
		const engine = createWanChaosEngine({
			duplicateRate: 1.0,
			jitterMs: 0,
			maxRttMs: 10,
			minRttMs: 10,
			packetLossRate: 0,
			reorderRate: 0,
			reorderSkewMs: 5,
			seed: 0x14d888,
		});
		closers.push(() => engine.close());
		const bus = createWanChaosByteBus(engine);
		const received: Uint8Array[] = [];
		const observedByte0: number[] = [];
		const unregister = bus.register("peer-b", (_from, bytes) => {
			observedByte0.push(requireDefined(bytes[0], "bytes[0]"));
			received.push(bytes);
			// Mutate first received copy to ensure duplicate delivery cannot alias it.
			bytes[0] = 0xee;
		});
		closers.push(unregister);

		const original = Buffer.from([0x11, 0x22, 0x33, 0x44]);
		bus.send("peer-a", "peer-b", original);
		// Mutate caller's Buffer immediately after send().
		original[0] = 0xff;
		await engine.drain(2_000);

		expect(received).toHaveLength(2);
		expect(observedByte0).toEqual([0x11, 0x11]);
		const firstReceived = requireDefined(received[0], "received[0]");
		const secondReceived = requireDefined(received[1], "received[1]");
		expect(firstReceived).not.toBe(secondReceived);
		expect(secondReceived[1]).toBe(0x22);
		expect(secondReceived[2]).toBe(0x33);
		expect(secondReceived[3]).toBe(0x44);

		// Burst partition that begins and immediately heals while a packet is in flight must drop it.
		const burstEngine = createWanChaosEngine({
			duplicateRate: 0,
			jitterMs: 0,
			maxRttMs: 160,
			minRttMs: 160,
			packetLossRate: 0,
			reorderRate: 0,
			seed: 0x14d889,
		});
		closers.push(() => burstEngine.close());
		let deliveredDuringBurst = 0;
		burstEngine.transmit({
			byteLength: 16,
			deliver: () => {
				deliveredDuringBurst += 1;
			},
			from: "peer-a",
			payload: "in-flight",
			to: "peer-b",
		});
		expect(burstEngine.telemetry().inFlight).toBe(1);
		burstEngine.partitionPeers(["peer-a"]);
		burstEngine.healAll();
		await burstEngine.drain(2_000);
		expect(deliveredDuringBurst).toBe(0);
		expect(burstEngine.telemetry().droppedPartition).toBe(1);

		// Partial heal of one peer out of a multi-peer isolated group newly partitions it from the
		// still-isolated peer and must drop in-flight packets between them immediately.
		burstEngine.partitionPeers(["peer-a", "peer-b"]);
		let deliveredAcrossPartialHeal = 0;
		burstEngine.transmit({
			byteLength: 16,
			deliver: () => {
				deliveredAcrossPartialHeal += 1;
			},
			from: "peer-a",
			payload: "within-minority",
			to: "peer-b",
		});
		expect(burstEngine.telemetry().inFlight).toBe(1);
		burstEngine.healPeers(["peer-a"]);
		burstEngine.healPeers(["peer-b"]);
		await burstEngine.drain(2_000);
		expect(deliveredAcrossPartialHeal).toBe(0);
		expect(burstEngine.telemetry().droppedPartition).toBe(2);
	});

	it("Scenario 1: SV v2 catch-up converges 32 concurrent writers (256 ops) under 100 ms RTT + 5% packet loss + reordering + duplication with 0 lost ops", async () => {
		const roomId = "peer-creator:14d000112233445566778899aabbccdd";
		const ingressId = "ingress-w4-wan-sv-v2";
		const anchor = shaHex("w4-wan-sv-v2-anchor");
		const writerCount = 32;
		const opsPerWriter = 8; // 256 total vertices (>64-tip cliff!)
		const writerKeys = Array.from({ length: writerCount }, (_, i) =>
			deterministicKeyPair(`w4-sv-author-${String(i).padStart(3, "0")}`, i + 1)
		).sort((left, right) => (left.publicKeyHex < right.publicKeyHex ? -1 : 1));
		const authors = writerKeys.map((k) => k.publicKeyHex);
		const pubKeyByAuthor = new Map<string, Uint8Array>(writerKeys.map((k) => [k.publicKeyHex, k.publicKey]));

		const creatorVertices: AuthorSvVertexEntry[] = [];
		const memberSeqs = new Map<string, Set<number>>();
		const memberAdmitted = new Set<string>();

		for (const key of writerKeys) {
			const held = new Set<number>();
			memberSeqs.set(key.publicKeyHex, held);
			for (let seq = 0; seq < opsPerWriter; seq++) {
				const entry = makeSignedSvEnvelope(key, seq, anchor, false);
				creatorVertices.push(entry);
				// Offline joiner holds seq 0 and seq 3 (leaving interior gaps 1,2 and tail 4..7 = 192 missing ops!).
				if (seq === 0 || seq === 3) {
					held.add(seq);
					memberAdmitted.add(entry.digest);
				}
			}
		}
		const initialMissing = creatorVertices.length - memberAdmitted.size;
		expect(initialMissing).toBe(192);

		const engine: WanChaosEngine = createWanChaosEngine({
			duplicateRate: 0.08,
			jitterMs: 12,
			maxRttMs: 120,
			minRttMs: 80,
			packetLossRate: 0.05,
			reorderRate: 0.35,
			reorderSkewMs: 35,
			seed: 0x14d0001,
		});
		closers.push(() => engine.close());
		const bus = createWanChaosByteBus(engine);

		const adapters = new Map<string, NodeRoomNetworkAdapter>();
		const peerIds = ["peer-creator", "peer-joiner"];
		let svReqFrames = 0;
		let svReqBytes = 0;
		let svDeltaFrames = 0;
		let svDeltaBytes = 0;
		let forgedRejected = 0;
		let duplicateDeliveriesIgnored = 0;
		let capturedControlId = "";

		const makePeer = (peerId: string) => {
			const net = fakeNetwork(peerId, false);
			Object.assign(net, {
				getAllPeers: () => peerIds.filter((p) => p !== peerId),
				peerAdvertisesProtocol: (_peer: string, protocol: string) => protocol === DRP_ROOM_HISTORY_SV_V2_PROTOCOL,
				sendMessage: (to: string, message: Message) => {
					if (capturedControlId.length === 0 && message.objectId.startsWith("/ts-drp/room-history/1/")) {
						capturedControlId = message.objectId;
					}
					const isDelta =
						message.data.byteLength >= AUTHOR_SV_V2_DELTA_PREFIX.byteLength &&
						AUTHOR_SV_V2_DELTA_PREFIX.every((b, idx) => message.data[idx] === b);
					const isReq =
						!isDelta &&
						message.data.byteLength >= AUTHOR_SV_V2_PREFIX.byteLength &&
						AUTHOR_SV_V2_PREFIX.every((b, idx) => message.data[idx] === b);
					if (isDelta) {
						svDeltaFrames += 1;
						svDeltaBytes += message.data.byteLength;
					} else if (isReq) {
						svReqFrames += 1;
						svReqBytes += message.data.byteLength;
					}
					const wireBytes = Message.encode(message).finish();
					bus.send(peerId, to, wireBytes);
					return Promise.resolve();
				},
			});
			const adapter = new NodeRoomNetworkAdapter(net, new NodeEphemeralAdapter(net, null));
			adapters.set(peerId, adapter);
			const unregister = bus.register(peerId, (from, bytes) => {
				const decoded = Message.decode(bytes);
				adapter.route(
					Message.create({
						data: decoded.data.slice(),
						objectId: decoded.objectId,
						sender: from,
						type: decoded.type,
					})
				);
			});
			closers.push(unregister);
			const port: NodeRoomNetworkPort = adapter.open(
				roomId,
				"peer-creator",
				() => Promise.resolve(),
				() => undefined
			);
			closers.push(() => port.close());
			return { adapter, net, port };
		};

		const creator = makePeer("peer-creator");
		const joiner = makePeer("peer-joiner");

		// Cryptographic Ed25519 admission gate on joiner: verifies real Ed25519 signatures and
		// deduplicates reordered/duplicated deliveries (no test-local digest allowlist).
		joiner.port.setIngressHandler(
			ingressId,
			() => undefined,
			(message) => {
				let envelope: unknown;
				try {
					envelope = decodeCanonical(message.data);
				} catch {
					forgedRejected += 1;
					return;
				}
				if (envelope === null || typeof envelope !== "object") {
					forgedRejected += 1;
					return;
				}
				const preimageBytes = Reflect.get(envelope, "preimageBytes");
				const signature = Reflect.get(envelope, "signature");
				if (
					!(preimageBytes instanceof Uint8Array) ||
					!(signature instanceof Uint8Array) ||
					signature.byteLength !== 64
				) {
					forgedRejected += 1;
					return;
				}
				let preimage: unknown;
				try {
					preimage = decodeCanonical(preimageBytes);
				} catch {
					forgedRejected += 1;
					return;
				}
				if (preimage === null || typeof preimage !== "object") {
					forgedRejected += 1;
					return;
				}
				const author = Reflect.get(preimage, "author");
				const authorSequence = Reflect.get(preimage, "authorSequence");
				const frameAnchor = Reflect.get(preimage, "anchor");
				if (typeof author !== "string" || typeof authorSequence !== "number" || frameAnchor !== anchor) {
					forgedRejected += 1;
					return;
				}
				const pubKey = pubKeyByAuthor.get(author);
				if (pubKey === undefined) {
					forgedRejected += 1;
					return;
				}
				const digestBytes = hashDomain("ts-drp/vertex/v3", preimageBytes);
				if (!ed25519.verify(signature, digestBytes, pubKey)) {
					forgedRejected += 1;
					return;
				}
				const digest = hex(digestBytes);
				if (memberAdmitted.has(digest)) {
					duplicateDeliveriesIgnored += 1;
					return;
				}
				memberAdmitted.add(digest);
				requireDefined(memberSeqs.get(author), `memberSeqs(${author})`).add(authorSequence);
			}
		);
		creator.port.setIngressHandler(
			ingressId,
			() => undefined,
			() => undefined
		);

		const creatorProvider: NodeRoomAuthorSequenceVectorProvider = {
			read: (kind) =>
				buildAuthorSequenceVector({
					authors,
					coveredDigests: creatorVertices.map((v) => v.digest),
					epochAnchorDigest: anchor,
					heldSequencesByAuthor: new Map(
						authors.map((author) => [author, Array.from({ length: opsPerWriter }, (_, s) => s)])
					),
					kind,
				}),
			diff: (remoteSv) =>
				diffAuthorSequenceVector({
					localAnchorDigest: anchor,
					localAuthors: authors,
					localVertices: creatorVertices,
					maxVerticesPerBatch: 32,
					remoteSv,
				}),
		};
		const joinerProvider: NodeRoomAuthorSequenceVectorProvider = {
			read: (kind) =>
				buildAuthorSequenceVector({
					authors,
					coveredDigests: [...memberAdmitted],
					epochAnchorDigest: anchor,
					heldSequencesByAuthor: new Map(authors.map((author) => [author, [...(memberSeqs.get(author) ?? [])]])),
					kind,
				}),
			diff: () => ({
				batches: [],
				missingVertices: [],
				mode: "delta",
				remoteAhead: true,
			}),
		};
		creator.port.setAuthorSequenceVectorSync?.(creatorProvider);
		joiner.port.setAuthorSequenceVectorSync?.(joinerProvider);

		const t0 = performance.now();
		let syncRounds = 0;
		const maxRounds = 16;
		while (memberAdmitted.size < creatorVertices.length && syncRounds < maxRounds) {
			syncRounds += 1;
			joiner.port.requestMissingRetainedHistory();
			const converged = await eventually(() => memberAdmitted.size === creatorVertices.length, 320, 15);
			if (converged) break;
		}
		await engine.drain(3_000);
		const elapsedMs = performance.now() - t0;

		// Inject a forged SV v2 delta batch (tampered Ed25519 signature) on the wire -> real Ed25519
		// signature verification MUST reject it fail-closed (while all 256 valid signed vertices were admitted)!
		expect(capturedControlId).toMatch(/^\/ts-drp\/room-history\/1\//);
		const firstWriterKey = requireDefined(writerKeys[0], "writerKeys[0]");
		const validControl = makeSignedSvEnvelope(firstWriterKey, 98, anchor, false);
		const validControlDecoded = decodeCanonical(validControl.envelopeBytes) as {
			preimageBytes: Uint8Array;
			signature: Uint8Array;
		};
		expect(
			ed25519.verify(
				validControlDecoded.signature,
				hashDomain("ts-drp/vertex/v3", validControlDecoded.preimageBytes),
				firstWriterKey.publicKey
			)
		).toBe(true);
		const forged = makeSignedSvEnvelope(firstWriterKey, 99, anchor, true);
		const forgedBatch = encodeAuthorSvDeltaBatch({
			batchIndex: 0,
			envelopes: [forged.envelopeBytes],
			epochAnchorDigest: anchor,
			hasMore: false,
			version: 2,
		});
		joiner.adapter.route(
			Message.create({
				data: forgedBatch,
				objectId: capturedControlId,
				sender: "peer-creator",
				type: MessageType.MESSAGE_TYPE_CUSTOM,
			})
		);
		const stats = engine.telemetry();
		const sampleSvFrameBytes = encodeAuthorSequenceVector(
			requireDefined(joinerProvider.read("ask"), "ask sequence vector")
		).byteLength;

		expect(memberAdmitted.size).toBe(creatorVertices.length);
		expect(forgedRejected).toBeGreaterThanOrEqual(1);
		expect(stats.droppedLoss).toBeGreaterThan(0);
		expect(stats.reordered).toBeGreaterThan(0);
		expect(stats.estimatedRttP50Ms).toBeGreaterThanOrEqual(60);
		expect(sampleSvFrameBytes).toBeLessThan(120);

		process.stderr.write(
			`[w4-chaos-s1:sv-v2] writers=${writerCount} ops=${creatorVertices.length} initialMissing=${initialMissing} ` +
				`converged=${memberAdmitted.size}/${creatorVertices.length} rounds=${syncRounds} elapsed=${elapsedMs.toFixed(1)}ms ` +
				`svFrame=${sampleSvFrameBytes}B reqs=${svReqFrames}(${svReqBytes}B) deltas=${svDeltaFrames}(${svDeltaBytes}B) ` +
				`wanRttP50/P95=${stats.estimatedRttP50Ms.toFixed(1)}/${stats.estimatedRttP95Ms.toFixed(1)}ms ` +
				`dropped=${stats.droppedLoss} reordered=${stats.reordered} dup=${stats.duplicated} dupIgnored=${duplicateDeliveriesIgnored} forgedRejected=${forgedRejected}\n`
		);
	}, 30_000);

	it("Scenario 2: v4 ephemeral 128 Hz continuity under 80 ms RTT + 3% packet loss + reordering + duplication + live epoch rollover has 0 sequence regressions and 0 authority mismatches", async () => {
		// Virtual time: the sends, the simulated WAN's delays and the channel's receive clock all run on one
		// fake clock, so which frame overtakes which follows from the seed and the schedule alone. On the host's
		// clock each frame's late timer reorders others, and the delivered counts below moved by several frames
		// from run to run, across their floors. (Closers run last first: real timers return after every channel closed.)
		vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
		closers.push(() => void vi.useRealTimers());
		const clock = (): number => globalThis.performance.now();
		const drain = async (timeoutMs: number): Promise<void> => {
			const drained = engine.drain(timeoutMs);
			await vi.advanceTimersByTimeAsync(timeoutMs);
			expect(await drained, "every in-flight frame was delivered").toBe(true);
		};
		const roomId = "room:w4-wan-ephemeral-v4";
		const authFor = (epoch: number) => {
			const h = (salt: number) => ((salt + epoch * 17) & 0xff).toString(16).padStart(2, "0").repeat(32);
			return Object.freeze({
				aclDigest: h(3),
				anchorDigest: h(5),
				epoch,
				objectId: roomId,
			});
		};
		const writersForEpoch = (epoch: number) =>
			new Set(epoch === 0 ? ["author-c", "author-w", "author-revoked"] : ["author-c", "author-w"]);
		const roster = new Map([
			["peer-c", "author-c"],
			["peer-w", "author-w"],
			["peer-revoked", "author-revoked"],
		]);
		const authorities = new Map<string, ReturnType<typeof authFor>>([
			["peer-c", authFor(0)],
			["peer-w", authFor(0)],
			["peer-revoked", authFor(0)],
		]);

		const engine = createWanChaosEngine({
			duplicateRate: 0.1,
			jitterMs: 10,
			maxRttMs: 95,
			minRttMs: 65,
			packetLossRate: 0.03,
			reorderRate: 0.35,
			reorderSkewMs: 30,
			seed: 0x14d0002,
		});
		closers.push(() => engine.close());
		const bus = createWanChaosByteBus(engine);

		const deliveredByPeer = new Map<string, DeliveredEphemeralFrame[]>([
			["peer-c", []],
			["peer-w", []],
		]);
		const maxSeqByReceiverSender = new Map<string, number>();
		let sequenceRegressions = 0;
		let steadyV4Bytes = 0;
		let rolloverV4Bytes = 0;
		let rolloverEpoch1ToEpoch0Delivered = 0;
		let rolloverEpoch0ToEpoch1Delivered = 0;

		const requireAuthority = (peerId: string) => requireDefined(authorities.get(peerId), `authority(${peerId})`);
		const requireDelivered = (peerId: string) => requireDefined(deliveredByPeer.get(peerId), `delivered(${peerId})`);
		const isPeerWriterInEpoch = (epoch: number, peer: string) => {
			const author = roster.get(peer);
			return author !== undefined && writersForEpoch(epoch).has(author);
		};

		const makeChannel = (peerId: string) => {
			let onIngress: ((ingress: EphemeralIngress) => void) | undefined;
			const unregister = bus.register(peerId, (from, bytes) => {
				onIngress?.({ bytes, sender: from });
			});
			closers.push(unregister);
			const ch = createEphemeralChannel(
				{
					authorForPeer: (p: string) => roster.get(p),
					authorizedPeers: () => {
						const cur = requireAuthority(peerId);
						return [...roster.keys()].filter((p) => p !== peerId && isPeerWriterInEpoch(cur.epoch, p)).sort();
					},
					currentAuthority: () => authorities.get(peerId),
					isAuthorized: (s: string) => {
						const cur = requireAuthority(peerId);
						const a = roster.get(s);
						return a !== undefined && writersForEpoch(cur.epoch).has(a);
					},
					isCurrentWriter: (a: string) => writersForEpoch(requireAuthority(peerId).epoch).has(a),
					localPeerId: peerId,
					maxEnvelopeBytes: () => 1_200,
					onMessage: (cb: (ingress: EphemeralIngress) => void) => {
						onIngress = cb;
						return () => {
							if (onIngress === cb) onIngress = undefined;
						};
					},
					onPeerDisconnect: () => () => undefined,
					send: (input: { bytes: Uint8Array; recipients: "all" | readonly string[] }) => {
						expect(input.bytes[0]).toBe(EPHEMERAL_COMPACT_WIRE_VERSION);
						expect(inspectEphemeralDeliveryClass(input.bytes)).toBe("unreliable-sequenced");
						if (input.bytes.byteLength === 80) steadyV4Bytes = 80;
						if (input.bytes.byteLength === 112) rolloverV4Bytes = 112;
						const cur = requireAuthority(peerId);
						const targets =
							input.recipients === "all"
								? [...roster.keys()].filter((p) => p !== peerId && isPeerWriterInEpoch(cur.epoch, p))
								: [...input.recipients];
						for (const to of targets) {
							bus.send(peerId, to, input.bytes);
						}
						return Promise.resolve(targets.length > 0);
					},
				} as Parameters<typeof createEphemeralChannel>[0],
				{
					maxMessageBytes: 512,
					maxSequencedKeys: 8,
					maxSequencedSenders: 8,
					receiveRateLimit: { burstMessages: 256, messagesPerSecond: 512 },
					wireVersion: 4,
				}
			);
			closers.push(() => ch.close());
			ch.subscribe((frame) => {
				const list = deliveredByPeer.get(peerId);
				if (list !== undefined) list.push(frame);
				const receiverEpoch = requireAuthority(peerId).epoch;
				const senderEpoch = requireDefined(frame.payload[2], "senderEpoch");
				if (peerId === "peer-w" && frame.sender === "peer-c" && receiverEpoch === 0 && senderEpoch === 1) {
					rolloverEpoch1ToEpoch0Delivered += 1;
				}
				if (peerId === "peer-c" && frame.sender === "peer-w" && receiverEpoch === 1 && senderEpoch === 0) {
					rolloverEpoch0ToEpoch1Delivered += 1;
				}
				const pairKey = `${peerId}<-${frame.sender}:${frame.key ?? ""}`;
				const prev = maxSeqByReceiverSender.get(pairKey) ?? 0;
				if (frame.sequence <= prev) {
					sequenceRegressions += 1;
				} else {
					maxSeqByReceiverSender.set(pairKey, frame.sequence);
				}
			});
			return ch;
		};

		const chCreator = makeChannel("peer-c");
		const chWriter = makeChannel("peer-w");
		const chRevoked = makeChannel("peer-revoked");

		// Stream 180 bidirectional frames at ~128 Hz (7.8 ms cadence) across live Epoch 0 -> Epoch 1 rollover!
		const totalTicks = 180;
		const t0 = clock();
		for (let tick = 0; tick < totalTicks; tick++) {
			// At tick 55: Creator adopts Epoch 1 (revoking peer-revoked) while Writer is still on Epoch 0!
			// Creator continues streaming at 128 Hz with compact v4 prevContextTag (112 B) while Writer is on Epoch 0.
			if (tick === 55) {
				authorities.set("peer-c", authFor(1));
			}
			// Ticks 90..124 (~265 ms): Writer pauses its own publish briefly while installing Epoch 1
			// (realistic snapshot-install window so all in-flight reordered/duplicated Epoch-0 frames clear before Epoch-1 frames start).
			const writerInstalling = tick >= 90 && tick < 124;
			if (tick === 124) {
				authorities.set("peer-w", authFor(1));
			}
			const poseCreator = new Uint8Array(32);
			poseCreator[0] = tick & 0xff;
			poseCreator[1] = (tick >>> 8) & 0xff;
			poseCreator[2] = requireAuthority("peer-c").epoch;
			await chCreator.publish({ class: "unreliable-sequenced", key: "pose", payload: poseCreator });
			if (!writerInstalling) {
				const poseWriter = new Uint8Array(32);
				poseWriter[0] = tick & 0xff;
				poseWriter[1] = (tick >>> 8) & 0xff;
				poseWriter[2] = requireAuthority("peer-w").epoch;
				await chWriter.publish({ class: "unreliable-sequenced", key: "pose", payload: poseWriter });
			}
			// Revoked peer attempts to inject epoch-0 frames after Creator moved to epoch 1.
			if (tick === 70 || tick === 130) {
				const poseRevoked = new Uint8Array(32);
				poseRevoked[0] = tick & 0xff;
				poseRevoked[1] = (tick >>> 8) & 0xff;
				poseRevoked[2] = requireAuthority("peer-revoked").epoch;
				await chRevoked.publish({ class: "unreliable-sequenced", key: "pose", payload: poseRevoked });
			}
			// Pace at ~128 Hz (~7.8 ms/tick)
			const targetElapsed = ((tick + 1) * 1000) / 128;
			await vi.advanceTimersByTimeAsync(targetElapsed - (clock() - t0));
		}
		const elapsedMs = clock() - t0;
		await drain(3_000);

		// Capture steady-stream stats before testing explicit cross-room contextTag mismatch rejection.
		const cStats = chCreator.stats();
		const wStats = chWriter.stats();
		const wan = engine.telemetry();
		const cDelivered = requireDelivered("peer-c").filter((f) => f.sender === "peer-w").length;
		const wDelivered = requireDelivered("peer-w").filter((f) => f.sender === "peer-c").length;

		const honestCreatorAuthMismatches = cStats.authorityMismatch - cStats.unauthorized;
		expect(sequenceRegressions).toBe(0);
		expect(honestCreatorAuthMismatches).toBe(0);
		expect(wStats.authorityMismatch).toBe(0);
		expect(cStats.unauthorized).toBeGreaterThanOrEqual(1);
		expect(cStats.stale + wStats.stale).toBeGreaterThan(0);

		// Explicitly verify cross-room contextTag mismatch rejection on the live receiver.
		const roomATag = computeEphemeralContextTag(requireAuthority("peer-w"));
		const roomBTag = computeEphemeralContextTag({ ...requireAuthority("peer-w"), objectId: "room:other-room" });
		expect(roomBTag.byteLength).toBe(32);
		expect(hex(roomBTag)).not.toBe(hex(roomATag));
		let capturedOtherRoomFrame: Uint8Array | undefined;
		const chOtherRoom = createEphemeralChannel(
			{
				authorForPeer: (p: string) => roster.get(p),
				authorizedPeers: () => ["peer-w"],
				currentAuthority: () => ({ ...requireAuthority("peer-c"), objectId: "room:other-room" }),
				isAuthorized: () => true,
				isCurrentWriter: () => true,
				localPeerId: "peer-c",
				maxEnvelopeBytes: () => 1_200,
				onMessage: () => () => undefined,
				onPeerDisconnect: () => () => undefined,
				send: (input: { bytes: Uint8Array }) => {
					capturedOtherRoomFrame = Uint8Array.from(input.bytes);
					return Promise.resolve(true);
				},
			} as Parameters<typeof createEphemeralChannel>[0],
			{
				maxMessageBytes: 512,
				maxSequencedKeys: 8,
				maxSequencedSenders: 8,
				wireVersion: 4,
			}
		);
		closers.push(() => chOtherRoom.close());
		await chOtherRoom.publish({ class: "unreliable-sequenced", key: "pose", payload: new Uint8Array(32) });
		expect(capturedOtherRoomFrame).toBeDefined();
		bus.send("peer-c", "peer-w", requireDefined(capturedOtherRoomFrame, "capturedOtherRoomFrame"), {
			bypassLoss: true,
		});
		await drain(2_000);
		// Cross-room frame with valid sender but wrong room contextTag must be rejected as authorityMismatch!
		expect(chWriter.stats().authorityMismatch).toBeGreaterThanOrEqual(1);
		expect(requireDelivered("peer-w").filter((f) => f.sender === "peer-c").length).toBe(wDelivered);
		expect(steadyV4Bytes).toBe(80);
		expect(rolloverV4Bytes).toBe(112);
		expect(wan.droppedLoss).toBeGreaterThan(0);
		expect(wan.reordered).toBeGreaterThan(0);
		expect(wan.duplicated).toBeGreaterThan(0);
		// Even under 3% loss + 35% reordering (where older overtaken frames are dropped as stale),
		// high continuity is maintained across the live rollover, including verified adjacent-epoch deliveries!
		expect(rolloverEpoch1ToEpoch0Delivered).toBeGreaterThan(0);
		expect(rolloverEpoch0ToEpoch1Delivered).toBeGreaterThan(0);
		expect(cDelivered).toBeGreaterThanOrEqual(Math.floor(totalTicks * 0.45));
		expect(wDelivered).toBeGreaterThanOrEqual(Math.floor(totalTicks * 0.55));

		process.stderr.write(
			`[w4-chaos-s2:eph-v4] ticks=${totalTicks} hz=${(totalTicks / (elapsedMs / 1000)).toFixed(1)} elapsed=${elapsedMs.toFixed(0)}ms ` +
				`delivered(c<-w=${cDelivered},w<-c=${wDelivered},rollover1->0=${rolloverEpoch1ToEpoch0Delivered},rollover0->1=${rolloverEpoch0ToEpoch1Delivered}) ` +
				`seqRegressions=${sequenceRegressions} ` +
				`honestAuthMismatch=${honestCreatorAuthMismatches + wStats.authorityMismatch} staleRejected=${cStats.stale + wStats.stale} ` +
				`revokedUnauth=${cStats.unauthorized} wireBytes(steady=${steadyV4Bytes}B,rollover=${rolloverV4Bytes}B) ` +
				`wanRttP50/P95=${wan.estimatedRttP50Ms.toFixed(1)}/${wan.estimatedRttP95Ms.toFixed(1)}ms dropped=${wan.droppedLoss} reordered=${wan.reordered} dup=${wan.duplicated}\n`
		);
	}, 30_000);

	it("Scenario 3: 3-of-4 BFT failover under 150 ms RTT + 2% packet loss + reordering + asymmetric Creator partition seals via pacemaker and partitioned Creator catches up with 0 divergence", async () => {
		const dir = mkdtempSync(join(tmpdir(), "ts-drp-w4-wan-bft-"));
		tempDirs.push(dir);

		const signerKeys = [
			deterministicKeyPair("signer-0", 61),
			deterministicKeyPair("signer-1", 62),
			deterministicKeyPair("signer-2", 63),
			deterministicKeyPair("signer-3", 64),
		];
		const writerKey = deterministicKeyPair("writer-wan", 71);
		const authorizedAuthors = new Map<string, Uint8Array>([[writerKey.publicKeyHex, writerKey.publicKey]]);

		const genesis = buildCertifiedGenesis({
			objectId: "attestedbft:14d0000314d0000314d0000314d00003",
			profileId: "attested-bft-v1",
			quorum: 3,
			signers: signerKeys,
		});

		const engine = createWanChaosEngine({
			duplicateRate: 0.05,
			jitterMs: 15,
			maxRttMs: 180,
			minRttMs: 120,
			packetLossRate: 0.02,
			reorderRate: 0.25,
			reorderSkewMs: 30,
			seed: 0x14d0003,
		});
		closers.push(() => engine.close());
		const mesh = createWanChaosMultiSignerMesh(engine, { maxRetransmits: 4, reliableRetransmitMs: 90 });
		closers.push(() => mesh.close());

		const openSigner = async (index: number): Promise<MultiSignerCloseCoordinatorHandle> => {
			const key = requireDefined(signerKeys[index], `signerKeys[${index}]`);
			const installed = installCertifiedAnchorTrustRoot(genesis.installInput);
			if (!installed.ok) throw new Error(installed.reason);
			const voteStore = await openNodeSealVoteStore({
				filename: join(dir, `${key.id}.sqlite`),
				initialization: "create",
			});
			closers.push(() => voteStore.close());
			const finality = await createRecoverableFinalitySigner({ seed: key.seed });
			const coordinator = await createMultiSignerCloseCoordinator({
				authorizedAuthors,
				exactCanonicalAvailabilityPolicyBytes: BFT_AVAILABILITY_POLICY_BYTES,
				exactCanonicalParametersBytes: BFT_PARAMETERS_BYTES,
				initialTrust: installed.trust,
				localSigner: {
					expectedStorageIncarnation: voteStore.observation.incarnation,
					signer: finality.signer,
					signerPublicKey: finality.publicKey,
					store: voteStore.store,
				},
				transport: mesh.connect(key.id),
			});
			closers.push(() => coordinator.close());
			return coordinator;
		};

		const signer0 = await openSigner(0);
		const signer1 = await openSigner(1);
		const signer2 = await openSigner(2);
		const signer3 = await openSigner(3);

		const writerInstalled = installCertifiedAnchorTrustRoot(genesis.installInput);
		if (!writerInstalled.ok) throw new Error(writerInstalled.reason);
		const writer = await createMultiSignerCloseCoordinator({
			authorizedAuthors,
			exactCanonicalAvailabilityPolicyBytes: BFT_AVAILABILITY_POLICY_BYTES,
			exactCanonicalParametersBytes: BFT_PARAMETERS_BYTES,
			initialTrust: writerInstalled.trust,
			localAuthor: {
				authorId: writerKey.publicKeyHex,
				signRegisteredVertexDigest: (digest) => ed25519.sign(digest, writerKey.seed),
			},
			transport: mesh.connect("writer-wan"),
		});
		closers.push(() => writer.close());

		const observerInstalled = installCertifiedAnchorTrustRoot(genesis.installInput);
		if (!observerInstalled.ok) throw new Error(observerInstalled.reason);
		const observer = await createMultiSignerCloseCoordinator({
			authorizedAuthors,
			exactCanonicalAvailabilityPolicyBytes: BFT_AVAILABILITY_POLICY_BYTES,
			exactCanonicalParametersBytes: BFT_PARAMETERS_BYTES,
			initialTrust: observerInstalled.trust,
			transport: mesh.connect("observer"),
		});
		closers.push(() => observer.close());

		const allPeers = [signer0, signer1, signer2, signer3, writer, observer];
		const survivors = [signer1, signer2, signer3, writer, observer];

		// 1. Epoch 0 active write over 150 ms RTT chaotic WAN.
		await writer.issueOperation({ key: "stage", type: "set", value: "epoch0-wan-live" });
		expect(await eventually(() => allPeers.every((p) => p.foldedState().stage === "epoch0-wan-live"), 5_000)).toBe(
			true
		);

		// 2. Genuinely ASYMMETRIC one-way WAN partition: block outbound traffic from primary Creator / Leader `signer-0`
		//    while leaving the reverse path (`majority -> signer-0`) open! `signer-0` cannot propose or vote to the
		//    majority, forcing genuine 3-of-4 pacemaker failover under asymmetric loss.
		engine.blockDirection(["signer-0"], ["signer-1", "signer-2", "signer-3", "writer-wan", "observer"]);
		expect(engine.isBlocked("signer-0", "signer-1")).toBe(true);
		expect(engine.isBlocked("signer-1", "signer-0")).toBe(false);

		// 3. Surviving 3-of-4 majority seals Epoch 0 -> Epoch 1 via BFT pacemaker rotation under 150 ms RTT + 2% loss!
		const failoverStart = performance.now();
		const seal0 = await signer1.sealEpoch({ closeReason: "wan-asymmetric-partition-failover", timeoutMs: 15_000 });
		const failover0Ms = performance.now() - failoverStart;
		expect(seal0.epoch).toBe(0);
		expect(seal0.successorEpoch).toBe(1);
		expect(seal0.failoverOccurred).toBe(true);
		expect(seal0.round).toBeGreaterThanOrEqual(1);
		expect(seal0.quorum).toBe(3);
		expect(seal0.signerIds).toEqual(["signer-1", "signer-2", "signer-3"]);
		expect(await eventually(() => survivors.every((p) => p.status().currentEpoch === 1), 5_000)).toBe(true);
		// Because the reverse link (`majority -> signer-0`) remained genuinely open during the asymmetric
		// partition, `signer-0` received the verified 3-of-4 CommitQC from the majority (proving true asymmetry!).
		expect(await eventually(() => signer0.status().currentEpoch === 1, 5_000)).toBe(true);

		// Independently verify real Ed25519 CommitQC for Epoch 0 -> 1 via @ts-drp/protocol-v3/seal!
		const t0Record = signer1.transitions()[0];
		expect(t0Record).toBeDefined();
		const verifyAuth = openSealAuthority({
			signerPublicKey: requireDefined(signerKeys[1], "signerKeys[1]").publicKey,
			trust: genesis.trust,
		});
		expect(verifyAuth.ok).toBe(true);
		if (verifyAuth.ok && t0Record !== undefined) {
			const qc = verifySealQC({
				authority: verifyAuth.authority,
				exactCanonicalQcBytes: t0Record.exactCanonicalCommitQcBytes,
			});
			expect(qc.ok).toBe(true);
			if (qc.ok) {
				expect(qc.phase).toBe("commit");
				expect(qc.valueDigest).toBe(seal0.valueDigest);
			}
		}

		// 4. Escalate to full bidirectional partition for Epoch 1 -> Epoch 2 so `signer-0` falls behind by a full epoch
		//    while surviving 3-of-4 signers keep writing and sealing under failover.
		engine.partitionPeers(["signer-0"]);
		expect(engine.isBlocked("signer-1", "signer-0")).toBe(true);
		await writer.issueOperation({ key: "stage", type: "set", value: "epoch1-under-failover" });
		await writer.issueOperation({ key: "wanWrites", type: "set", value: 2 });
		expect(await eventually(() => survivors.every((p) => p.foldedState().wanWrites === 2), 5_000)).toBe(true);
		const seal1 = await signer2.sealEpoch({ closeReason: "wan-failover-epoch-2", timeoutMs: 15_000 });
		expect(seal1.epoch).toBe(1);
		expect(seal1.successorEpoch).toBe(2);
		expect(seal1.failoverOccurred).toBe(true);
		expect(seal1.signerIds).toEqual(["signer-1", "signer-2", "signer-3"]);
		expect(await eventually(() => survivors.every((p) => p.status().currentEpoch === 2), 5_000)).toBe(true);
		// Partitioned minority Creator MUST remain on Epoch 1 until healed (never forged a conflicting Epoch 2 cut!).
		expect(signer0.status().currentEpoch).toBe(1);

		await writer.issueOperation({ key: "epoch2Verified", type: "set", value: true });
		expect(await eventually(() => survivors.every((p) => p.foldedState().epoch2Verified === true), 5_000)).toBe(true);

		// 5. Heal WAN partition -> former partitioned Creator catches up cleanly to Epoch 2 with 0 divergence!
		engine.healAll();
		const catchupStart = performance.now();
		const caughtUpEpoch = await signer0.requestCatchUp({ timeoutMs: 10_000 });
		const catchupMs = performance.now() - catchupStart;
		expect(caughtUpEpoch).toBe(2);
		expect(await eventually(() => signer0.foldedState().epoch2Verified === true, 5_000)).toBe(true);

		const expectedDigest = signer1.stateDigest();
		const expectedAnchor = seal1.successorAnchorDigest;
		const expectedState = {
			epoch2Verified: true,
			stage: "epoch1-under-failover",
			wanWrites: 2,
		};
		for (const peer of allPeers) {
			expect(peer.status().currentEpoch).toBe(2);
			expect(peer.status().currentAnchorDigest).toBe(expectedAnchor);
			expect(peer.stateDigest()).toBe(expectedDigest);
			expect(peer.foldedState()).toEqual(expectedState);
			expect(peer.equivocations()).toHaveLength(0);
		}

		const wan = engine.telemetry();
		expect(wan.droppedPartition).toBeGreaterThan(0);
		expect(wan.estimatedRttP50Ms).toBeGreaterThanOrEqual(100);
		expect(wan.delivered).toBeGreaterThan(0);

		process.stderr.write(
			`[w4-chaos-s3:bft-3of4] failover0=${failover0Ms.toFixed(0)}ms(r=${seal0.round},leader=${seal0.leaderId}) ` +
				`failover1=${seal1.elapsedMs.toFixed(0)}ms(r=${seal1.round},leader=${seal1.leaderId}) ` +
				`creatorCatchup=${catchupMs.toFixed(0)}ms(0->${caughtUpEpoch}) equivocations=0 divergence=0 ` +
				`wanRttP50/P95=${wan.estimatedRttP50Ms.toFixed(1)}/${wan.estimatedRttP95Ms.toFixed(1)}ms ` +
				`droppedLoss=${wan.droppedLoss} droppedPart=${wan.droppedPartition} reordered=${wan.reordered} dup=${wan.duplicated}\n`
		);
	}, 45_000);

	it("validates parameterized 64/128/256-writer sharded partitioning, mandatory workload minimums, and fail-closed evaluator bounds", async () => {
		expect(R10_SUPPORTED_WRITERS).toEqual([64, 128, 256]);
		// Rejects larger writer counts in single-process mode fail-closed.
		await expect(runR10Subprocess({ mode: "single", writers: 128 })).rejects.toThrow(
			"R10_SINGLE_MODE_WRITERS_UNSUPPORTED"
		);
		await expect(runR10Sharded({ offlineCohortSize: 0, writers: 64 })).rejects.toThrow(
			"R10_OFFLINE_COHORT_SIZE_INVALID"
		);
		await expect(runR10Sharded({ offlineCohortSize: 64, writers: 64 })).rejects.toThrow(
			"R10_OFFLINE_COHORT_SIZE_INVALID"
		);
		await expect(runR10Sharded({ displacedPerEpoch: 0, writers: 64 })).rejects.toThrow(
			"R10_DISPLACED_PER_EPOCH_INVALID"
		);
		await expect(runR10Sharded({ displacedPerEpoch: 12, offlineCohortSize: 8, writers: 64 })).rejects.toThrow(
			"R10_DISPLACED_PER_EPOCH_INVALID"
		);
		for (const [writers, shards] of [
			[64, 7],
			[128, 14],
			[256, 12],
		] as const) {
			const parts = partitionWriterIndices(writers, shards);
			expect(parts).toHaveLength(shards);
			const flat = parts.flat();
			expect(flat).toHaveLength(writers - 1);
			expect(new Set(flat).size).toBe(writers - 1);
			expect(flat[0]).toBe(1);
			expect(flat.at(-1)).toBe(writers - 1);

			const zoneCount = writers / 64;
			const epochs = 5;
			const epochRecords = Array.from({ length: epochs + 1 }, (_, epoch) => ({
				admittedMoves: writers,
				anchorDigest: epoch.toString(16).padStart(64, "a"),
				epoch,
				recoveredDisplaced: epoch === 0 ? 0 : R10_DISPLACED_PER_EPOCH * zoneCount,
				worldBytes: 32_768,
				worldDigest: epoch.toString(16).padStart(64, "b"),
			}));
			const samples = Array.from({ length: epochs + 1 }, (_, epoch) => ({
				epoch,
				gcTurns: 3,
				memory: {
					arrayBuffers: 4_000_000,
					external: 6_000_000,
					heapUsed: 90_000_000,
					ownedBytes: 94_000_000,
					rss: 160_000_000,
				},
				postGc: true,
			}));
			const validReport = {
				completedTransitions: epochs,
				creatorLullsMaintained: 2 * zoneCount,
				creatorRestarts: 2 * zoneCount,
				digestMismatches: 0,
				displacedPerEpoch: R10_DISPLACED_PER_EPOCH * zoneCount,
				epochRecords,
				offlineCohortSize: R10_OFFLINE_COHORT_SIZE * zoneCount,
				peakMaintenanceProofBytes: 1_500_000,
				peakOrdinaryProofBytes: 1_040_000,
				proofExhaustions: 0,
				samples,
				semanticDigest: r10SemanticDigest(epochRecords),
				targetEpochs: epochs,
				totalDisplacedRecovered: R10_DISPLACED_PER_EPOCH * zoneCount * epochs,
				totalMovesAdmitted: writers * (epochs + 1),
				totalOfflineCohortReturns: R10_OFFLINE_COHORT_SIZE * zoneCount * epochs,
				writers,
				...(zoneCount > 1
					? {
							wave3CarrierTelemetry: {
								aclV4Bytes: writers * 33,
								frontiersV4Bytes: writers * 8,
								lastSnapshotV2Bytes: writers * 42,
								lastSvV2FrameBytes: writers + 61,
								verifiedColumnarEpochs: epochs + 1,
								writers,
							},
							zoneSamples: Array.from({ length: zoneCount }, () => samples),
						}
					: {}),
			};
			const evalResult = evaluateR10Report(validReport);
			expect(evalResult.digestMismatches).toBe(0);
			expect(evalResult.ordinaryProofHeadroomBytes).toBeGreaterThan(0);
			expect(evalResult.topology).toBe(zoneCount === 1 ? "single-room-sharded" : "multi-zone-sharded");
			expect(evalResult.acceptanceEligible).toBe(false);
			if (zoneCount === 1) {
				const singleProcEval = evaluateR10Report({ ...validReport, mode: "single" });
				expect(singleProcEval.topology).toBe("single-room-single-process");
			} else {
				expect(() => evaluateR10Report({ ...validReport, zoneSamples: undefined })).toThrow(
					"R10_ZONE_SAMPLES_REQUIRED"
				);
				expect(() => evaluateR10Report({ ...validReport, wave3CarrierTelemetry: undefined })).toThrow(
					"R10_WAVE3_CARRIERS_REQUIRED"
				);
			}

			// Evaluator must reject zero/under-minimum offline cohort or displaced workloads fail-closed.
			expect(() => evaluateR10Report({ ...validReport, offlineCohortSize: 0, totalOfflineCohortReturns: 0 })).toThrow(
				"R10_OFFLINE_COHORT_SIZE_INVALID"
			);
			expect(() => evaluateR10Report({ ...validReport, displacedPerEpoch: 0, totalDisplacedRecovered: 0 })).toThrow(
				"R10_DISPLACED_PER_EPOCH_INVALID"
			);
		}
	});

	it(
		"Scenario 4a: Real 128-writer 16-process multi-zone sharded R10 endurance (2x64w concurrent zones on room-database + global 128w ACL v4 / Columnar v2 / SV v2 carriers, 0 mismatches, 0 orphans)",
		async () => {
			const epochs = Number(process.env.R10_128W_EPOCHS ?? 5);
			const writerShards = Number(process.env.R10_128W_SHARDS ?? 14);
			const summary = await runR10Sharded({
				epochs,
				restartEvery: 2,
				storageLayout: "room-database",
				verbose: process.env.R10_VERBOSE === "1",
				writerShards,
				writers: 128,
			});

			expect(summary.mode).toBe("sharded");
			expect(summary.topology).toBe("multi-zone-sharded");
			expect(summary.proofScope).toBe("per-zone-64w-live-v3-plus-global-wave3-carriers");
			expect(summary.storageLayout).toBe("room-database");
			expect(summary.writers).toBe(128);
			expect(summary.zoneCount).toBe(2);
			expect(summary.completedTransitions).toBe(epochs);
			expect(summary.totalMovesAdmitted).toBe(128 * (epochs + 1));
			expect(summary.totalOfflineCohortReturns).toBe(summary.offlineCohortSize * epochs);
			expect(summary.totalDisplacedRecovered).toBe(summary.displacedPerEpoch * epochs);
			expect(summary.digestMismatches).toBe(0);
			expect(summary.proofExhaustions).toBe(0);
			expect(summary.peakMaintenanceProofBytes).toBeGreaterThan(0);
			expect(summary.peakMaintenanceProofBytes).toBeLessThanOrEqual(R10_MAINTENANCE_PROOF_LIMIT_BYTES);
			expect(summary.peakOrdinaryProofBytes).toBeGreaterThan(0);
			expect(summary.peakOrdinaryProofBytes).toBeLessThanOrEqual(R10_ORDINARY_PROOF_LIMIT_BYTES);
			expect(summary.evaluation.maximumHeapUsed).toBeLessThan(R10_ABSOLUTE_HEAP_LIMIT_BYTES);
			expect(summary.evaluation.maximumOwnedBytes).toBeLessThan(R10_ABSOLUTE_HEAP_LIMIT_BYTES);
			expect(summary.evaluation.ownedBytesSlope).toBeLessThanOrEqual(R10_CI_SLOPE_LIMIT_BYTES);
			expect(summary.sharded.processCount).toBe(2 + writerShards);
			expect(summary.sharded.childProcessSummary.spawnedCount).toBe(2 + writerShards);
			expect(summary.sharded.childProcessSummary.cleanExitCount).toBe(2 + writerShards);
			expect(summary.sharded.childProcessSummary.orphanCount).toBe(0);
			for (const pid of summary.sharded.childProcessSummary.pids) {
				expect(isProcessAlive(pid)).toBe(false);
			}
			expect(summary.wave3CarrierTelemetry).not.toBeNull();
			if (summary.wave3CarrierTelemetry !== null) {
				expect(summary.wave3CarrierTelemetry.aclV4Bytes).toBeLessThan(summary.wave3CarrierTelemetry.aclV3Bytes / 3);
				expect(summary.wave3CarrierTelemetry.verifiedColumnarEpochs).toBe(epochs + 1);
				expect(summary.wave3CarrierTelemetry.lastSvV2FrameBytes).toBeLessThan(300);
			}

			process.stderr.write(
				`[w4-chaos-s4a:128w] procs=${summary.sharded.processCount}(zones=${summary.zoneCount}) epochs=${epochs} elapsed=${(summary.elapsedMs / 1000).toFixed(1)}s ` +
					`sealP50=${summary.latenciesMs.sealP50.toFixed(1)}ms adoptP50=${summary.latenciesMs.adoptP50.toFixed(1)}ms ` +
					`lullP50=${summary.latenciesMs.lullP50.toFixed(1)}ms installWaveP50=${summary.latenciesMs.installWaveP50.toFixed(0)}ms ` +
					`writerLullP50=${summary.latenciesMs.writerLullP50.toFixed(1)}ms ` +
					`creatorMaxRss=${(summary.evaluation.maximumRss / (1024 * 1024)).toFixed(1)}MiB ` +
					`creatorMaxOwned=${(summary.evaluation.maximumOwnedBytes / (1024 * 1024)).toFixed(1)}MiB ` +
					`peakOrdProof=${summary.peakOrdinaryProofBytes}B(${((1 - summary.peakOrdinaryProofBytes / R10_ORDINARY_PROOF_LIMIT_BYTES) * 100).toFixed(1)}% headroom) ` +
					`peakMaintProof=${summary.peakMaintenanceProofBytes}B ` +
					`aclV4=${summary.wave3CarrierTelemetry?.aclV4Bytes}B/${summary.wave3CarrierTelemetry?.aclV3Bytes}B ` +
					`snapV2=${summary.wave3CarrierTelemetry?.lastSnapshotV2Bytes}B/${summary.wave3CarrierTelemetry?.lastSnapshotV1Bytes}B ` +
					`svV2=${summary.wave3CarrierTelemetry?.lastSvV2FrameBytes}B mismatches=${summary.digestMismatches} orphans=${summary.sharded.childProcessSummary.orphanCount}\n`
			);
		},
		Math.max(600_000, Number(process.env.R10_128W_EPOCHS ?? 5) * 45_000)
	);

	it(
		"Scenario 4b: Real 256-writer 16-process multi-zone sharded R10 endurance (4x64w concurrent zones on room-database + global 256w ACL v4 / Columnar v2 / SV v2 carriers, 0 mismatches, 0 orphans)",
		async () => {
			const epochs = Number(process.env.R10_256W_EPOCHS ?? 5);
			const writerShards = Number(process.env.R10_256W_SHARDS ?? 12);
			const summary = await runR10Sharded({
				epochs,
				restartEvery: 2,
				storageLayout: "room-database",
				verbose: process.env.R10_VERBOSE === "1",
				writerShards,
				writers: 256,
			});

			expect(summary.mode).toBe("sharded");
			expect(summary.topology).toBe("multi-zone-sharded");
			expect(summary.proofScope).toBe("per-zone-64w-live-v3-plus-global-wave3-carriers");
			expect(summary.storageLayout).toBe("room-database");
			expect(summary.writers).toBe(256);
			expect(summary.zoneCount).toBe(4);
			expect(summary.completedTransitions).toBe(epochs);
			expect(summary.totalMovesAdmitted).toBe(256 * (epochs + 1));
			expect(summary.totalOfflineCohortReturns).toBe(summary.offlineCohortSize * epochs);
			expect(summary.totalDisplacedRecovered).toBe(summary.displacedPerEpoch * epochs);
			expect(summary.digestMismatches).toBe(0);
			expect(summary.proofExhaustions).toBe(0);
			expect(summary.peakMaintenanceProofBytes).toBeGreaterThan(0);
			expect(summary.peakMaintenanceProofBytes).toBeLessThanOrEqual(R10_MAINTENANCE_PROOF_LIMIT_BYTES);
			expect(summary.peakOrdinaryProofBytes).toBeGreaterThan(0);
			expect(summary.peakOrdinaryProofBytes).toBeLessThanOrEqual(R10_ORDINARY_PROOF_LIMIT_BYTES);
			expect(summary.evaluation.maximumHeapUsed).toBeLessThan(R10_ABSOLUTE_HEAP_LIMIT_BYTES);
			expect(summary.evaluation.maximumOwnedBytes).toBeLessThan(R10_ABSOLUTE_HEAP_LIMIT_BYTES);
			expect(summary.evaluation.ownedBytesSlope).toBeLessThanOrEqual(R10_CI_SLOPE_LIMIT_BYTES);
			expect(summary.sharded.processCount).toBe(4 + writerShards);
			expect(summary.sharded.childProcessSummary.spawnedCount).toBe(4 + writerShards);
			expect(summary.sharded.childProcessSummary.cleanExitCount).toBe(4 + writerShards);
			expect(summary.sharded.childProcessSummary.orphanCount).toBe(0);
			for (const pid of summary.sharded.childProcessSummary.pids) {
				expect(isProcessAlive(pid)).toBe(false);
			}
			expect(summary.wave3CarrierTelemetry).not.toBeNull();
			if (summary.wave3CarrierTelemetry !== null) {
				expect(summary.wave3CarrierTelemetry.aclV4Bytes).toBeLessThan(summary.wave3CarrierTelemetry.aclV3Bytes / 3);
				expect(summary.wave3CarrierTelemetry.verifiedColumnarEpochs).toBe(epochs + 1);
				expect(summary.wave3CarrierTelemetry.lastSvV2FrameBytes).toBeLessThan(600);
			}

			process.stderr.write(
				`[w4-chaos-s4b:256w] procs=${summary.sharded.processCount}(zones=${summary.zoneCount}) epochs=${epochs} elapsed=${(summary.elapsedMs / 1000).toFixed(1)}s ` +
					`sealP50=${summary.latenciesMs.sealP50.toFixed(1)}ms adoptP50=${summary.latenciesMs.adoptP50.toFixed(1)}ms ` +
					`lullP50=${summary.latenciesMs.lullP50.toFixed(1)}ms installWaveP50=${summary.latenciesMs.installWaveP50.toFixed(0)}ms ` +
					`writerLullP50=${summary.latenciesMs.writerLullP50.toFixed(1)}ms ` +
					`creatorMaxRss=${(summary.evaluation.maximumRss / (1024 * 1024)).toFixed(1)}MiB ` +
					`creatorMaxOwned=${(summary.evaluation.maximumOwnedBytes / (1024 * 1024)).toFixed(1)}MiB ` +
					`peakOrdProof=${summary.peakOrdinaryProofBytes}B(${((1 - summary.peakOrdinaryProofBytes / R10_ORDINARY_PROOF_LIMIT_BYTES) * 100).toFixed(1)}% headroom) ` +
					`peakMaintProof=${summary.peakMaintenanceProofBytes}B ` +
					`aclV4=${summary.wave3CarrierTelemetry?.aclV4Bytes}B/${summary.wave3CarrierTelemetry?.aclV3Bytes}B ` +
					`snapV2=${summary.wave3CarrierTelemetry?.lastSnapshotV2Bytes}B/${summary.wave3CarrierTelemetry?.lastSnapshotV1Bytes}B ` +
					`svV2=${summary.wave3CarrierTelemetry?.lastSvV2FrameBytes}B mismatches=${summary.digestMismatches} orphans=${summary.sharded.childProcessSummary.orphanCount}\n`
			);
		},
		Math.max(900_000, Number(process.env.R10_256W_EPOCHS ?? 5) * 60_000)
	);
});
