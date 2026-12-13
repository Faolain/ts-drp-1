/* eslint-disable @typescript-eslint/explicit-function-return-type, jsdoc/require-jsdoc -- Plain JavaScript 8-process sharded runtime and loopback TCP wire relay for Phase 6c-r / R10. */
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, statSync } from "node:fs";
import { createConnection, createServer } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { monitorEventLoopDelay, performance } from "node:perf_hooks";
import { fileURLToPath, pathToFileURL } from "node:url";

import { workspacePackageImportHook } from "../../tests/fixtures/shared/workspace-package-subprocess.mjs";

const REPOSITORY_ROOT = resolve(import.meta.dirname, "../..");
const EMPTY_BUFFER = Buffer.alloc(0);

const FRAME_HELLO = 1;
const FRAME_RPC_REQ = 2;
const FRAME_RPC_RES = 3;
const FRAME_WIRE_PUB = 4;
const FRAME_WIRE_PUB_ACK = 5;
const FRAME_SNAP_OPEN = 6;
const FRAME_SNAP_DATA = 7;
const FRAME_SNAP_CLOSE = 8;
const FRAME_SNAP_ABORT = 9;

const SQLITE_FAMILY_SUFFIX = Object.freeze({
	ahe: "",
	issuance: ".drp-issuance-v1.sqlite",
	journal: ".drp-live-journal-v1.sqlite",
	signing: "",
	snapshots: ".drp-snapshot-quarantine-v1.sqlite",
});

function hex(bytes) {
	return Buffer.from(bytes).toString("hex");
}

function required(value, label = "R10_SHARDED_REQUIRED_VALUE") {
	if (value === undefined || value === null) throw new TypeError(label);
	return value;
}

function maxOf(values) {
	let max = 0;
	for (let i = 0; i < values.length; i += 1) {
		const v = values[i];
		if (v > max) max = v;
	}
	return max;
}

function percentile(values, p) {
	if (values.length === 0) return 0;
	const sorted = [...values].sort((left, right) => left - right);
	const index = Math.min(sorted.length - 1, Math.floor(sorted.length * p));
	return sorted[index] ?? 0;
}

function sqliteStoreFile(directory, family, name) {
	const digest = createHash("sha256")
		.update(JSON.stringify([family, name]))
		.digest("hex");
	return join(directory, `${digest}.sqlite${SQLITE_FAMILY_SUFFIX[family] ?? ""}`);
}

function sqliteRoomDatabaseFile(directory, name) {
	const room = name.endsWith("--ahe") && name.length > 5 ? name.slice(0, -5) : name;
	const digest = createHash("sha256")
		.update(JSON.stringify(["room-database", room]))
		.digest("hex");
	return join(directory, `${digest}.sqlite`);
}

function directoryByteTotal(directory) {
	let files = 0;
	let bytes = 0;
	for (const name of readdirSync(directory)) {
		const stat = statSync(join(directory, name));
		if (stat.isFile()) {
			files += 1;
			bytes += stat.size;
		}
	}
	return Object.freeze({ bytes, files });
}

function encodeFrame(type, header, payload = EMPTY_BUFFER) {
	const headerBytes = Buffer.from(JSON.stringify(header), "utf8");
	const payloadBytes =
		payload instanceof Buffer
			? payload
			: payload instanceof Uint8Array
				? Buffer.from(payload.buffer, payload.byteOffset, payload.byteLength)
				: EMPTY_BUFFER;
	const totalLength = 1 + 4 + headerBytes.byteLength + payloadBytes.byteLength;
	const frame = Buffer.allocUnsafe(4 + totalLength);
	frame.writeUInt32BE(totalLength, 0);
	frame.writeUInt8(type, 4);
	frame.writeUInt32BE(headerBytes.byteLength, 5);
	headerBytes.copy(frame, 9);
	if (payloadBytes.byteLength > 0) payloadBytes.copy(frame, 9 + headerBytes.byteLength);
	return frame;
}

function sendFrame(socket, type, header, payload = EMPTY_BUFFER) {
	if (socket.destroyed || !socket.writable) return false;
	socket.write(encodeFrame(type, header, payload));
	return true;
}

function attachFrameDecoder(socket, onFrame) {
	const chunks = [];
	let bufferedBytes = 0;

	const readBytes = (count) => {
		if (chunks.length === 1 && chunks[0].byteLength === count) {
			bufferedBytes = 0;
			return chunks.pop();
		}
		const out = Buffer.allocUnsafe(count);
		let offset = 0;
		while (offset < count) {
			const head = chunks[0];
			const take = Math.min(head.byteLength, count - offset);
			head.copy(out, offset, 0, take);
			offset += take;
			bufferedBytes -= take;
			if (take === head.byteLength) {
				chunks.shift();
			} else {
				chunks[0] = head.subarray(take);
			}
		}
		return out;
	};

	const peekLength = () => {
		if (chunks[0].byteLength >= 4) return chunks[0].readUInt32BE(0);
		const tmp = Buffer.allocUnsafe(4);
		let offset = 0;
		for (const chunk of chunks) {
			const take = Math.min(chunk.byteLength, 4 - offset);
			chunk.copy(tmp, offset, 0, take);
			offset += take;
			if (offset === 4) break;
		}
		return tmp.readUInt32BE(0);
	};

	socket.on("data", (chunk) => {
		if (chunk.byteLength === 0) return;
		chunks.push(chunk);
		bufferedBytes += chunk.byteLength;
		while (bufferedBytes >= 4) {
			const totalLength = peekLength();
			if (bufferedBytes < 4 + totalLength) break;
			const body = readBytes(4 + totalLength);
			const type = body.readUInt8(4);
			const headerLength = body.readUInt32BE(5);
			const headerStart = 9;
			const headerEnd = headerStart + headerLength;
			const header = JSON.parse(body.subarray(headerStart, headerEnd).toString("utf8"));
			const payload =
				headerEnd < body.byteLength
					? new Uint8Array(body.buffer, body.byteOffset + headerEnd, body.byteLength - headerEnd).slice()
					: new Uint8Array(0);
			onFrame(type, header, payload);
		}
	});
}

function encodeRpcValue(value) {
	if (value === null || value === undefined) return value;
	if (value instanceof Uint8Array) {
		return { __r10_u8__: Buffer.from(value.buffer, value.byteOffset, value.byteLength).toString("base64") };
	}
	if (typeof value === "bigint") {
		return { __r10_bi__: value.toString() };
	}
	if (Array.isArray(value)) return value.map((item) => encodeRpcValue(item));
	if (typeof value === "object") {
		const out = {};
		for (const [key, entry] of Object.entries(value)) {
			if (entry !== undefined) out[key] = encodeRpcValue(entry);
		}
		return out;
	}
	return value;
}

function decodeRpcValue(value) {
	if (value === null || value === undefined || typeof value !== "object") return value;
	if (Array.isArray(value)) return value.map((item) => decodeRpcValue(item));
	if (Object.hasOwn(value, "__r10_u8__") && typeof value.__r10_u8__ === "string" && Object.keys(value).length === 1) {
		const decoded = Buffer.from(value.__r10_u8__, "base64");
		return new Uint8Array(decoded.buffer, decoded.byteOffset, decoded.byteLength).slice();
	}
	if (Object.hasOwn(value, "__r10_bi__") && typeof value.__r10_bi__ === "string" && Object.keys(value).length === 1) {
		return BigInt(value.__r10_bi__);
	}
	const out = {};
	for (const [key, entry] of Object.entries(value)) {
		out[key] = decodeRpcValue(entry);
	}
	return out;
}

async function postGcReading() {
	if (typeof globalThis.gc !== "function") throw new TypeError("R10_EXPOSE_GC_REQUIRED");
	for (let turn = 0; turn < 3; turn += 1) {
		globalThis.gc();
		await new Promise((done) => setImmediate(done));
	}
	const memory = process.memoryUsage();
	if (memory.arrayBuffers > memory.external) throw new TypeError("R10_MEMORY_ACCOUNTING_INVALID");
	return Object.freeze({
		arrayBuffers: memory.arrayBuffers,
		external: memory.external,
		heapUsed: memory.heapUsed,
		ownedBytes: memory.heapUsed + memory.arrayBuffers,
		rss: memory.rss,
	});
}

function buildIdentities(ed25519, writers, identityOffset = 0) {
	return Array.from({ length: writers }, (_, index) => {
		const globalIndex = identityOffset + index;
		const seed = new Uint8Array(32);
		seed[0] = 0x52;
		seed[1] = 0x10;
		const keyOrdinal = globalIndex + 1;
		seed[2] = keyOrdinal & 0xff;
		seed[3] = (keyOrdinal >>> 8) & 0xff;
		const publicKey = ed25519.getPublicKey(seed);
		return Object.freeze({
			author: hex(publicKey),
			globalIndex,
			index,
			peerId: `r10-peer-${globalIndex}`,
			publicKey,
			seed,
		});
	});
}

function blockFor(index, epoch) {
	return {
		id: `writer-${String(index).padStart(2, "0")}`,
		kind: "stone",
		x: epoch,
		y: index,
	};
}

export function partitionWriterIndices(totalWriters, writerShards) {
	const nonCreatorCount = totalWriters - 1;
	if (!Number.isSafeInteger(writerShards) || writerShards < 1 || writerShards > nonCreatorCount) {
		throw new TypeError(`R10_WRITER_SHARDS_INVALID:${String(writerShards)}`);
	}
	const base = Math.floor(nonCreatorCount / writerShards);
	const extra = nonCreatorCount % writerShards;
	const shards = [];
	let cursor = 1;
	for (let shard = 0; shard < writerShards; shard += 1) {
		const count = base + (shard < extra ? 1 : 0);
		const indices = [];
		for (let offset = 0; offset < count; offset += 1) {
			indices.push(cursor++);
		}
		shards.push(Object.freeze(indices));
	}
	return Object.freeze(shards);
}

function createR10StorageHost(storageNodeModule, directory, reopen, storageLayout) {
	if (storageLayout === "legacy") {
		const initialization = ({ family, name }) =>
			reopen && existsSync(sqliteStoreFile(directory, family, name)) ? "reopen" : "create";
		return storageNodeModule.createNodeV3RoomStorageHost({ directory, initialization });
	}
	if (storageLayout === "room-database") {
		const initialization = ({ name }) =>
			reopen && existsSync(sqliteRoomDatabaseFile(directory, name)) ? "reopen" : "create";
		return storageNodeModule.createNodeV3RoomStorageHost({
			directory,
			initialization,
			storageLayout: "room-database",
		});
	}
	throw new TypeError(`R10_STORAGE_LAYOUT_INVALID:${String(storageLayout)}`);
}

function createLoopbackNetworkNode(peerId, publishMessage) {
	const topics = new Set();
	return {
		peerId,
		membershipVerifier: undefined,
		start: () => Promise.resolve(),
		stop: () => Promise.resolve(),
		restart: () => Promise.resolve(),
		isDialable: () => Promise.resolve(true),
		changeTopicScoreParams: () => undefined,
		removeTopicScoreParams: () => undefined,
		subscribe: (topic) => topics.add(topic),
		unsubscribe: (topic) => topics.delete(topic),
		connectToBootstraps: () => Promise.resolve(),
		connect: () => Promise.resolve(),
		disconnect: () => Promise.resolve(),
		getPeerMultiaddrs: () => Promise.resolve([]),
		getBootstrapNodes: () => [],
		getSubscribedTopics: () => [...topics],
		getMultiaddrs: () => ["/ip4/127.0.0.1/tcp/1"],
		getAllPeers: () => [],
		getGroupPeers: () => [],
		broadcastMessage: () => Promise.resolve(),
		publishMessage,
		sendMessage: () => Promise.resolve(),
		sendMessageToRandomPeer: () => Promise.resolve(),
		sendGroupMessage: () => Promise.resolve(),
		subscribeToMessageQueue: () => undefined,
		onGroupPeerChange: () => () => undefined,
		gossipTopicFor: (message) => message.objectId,
	};
}

async function runPool(items, concurrency, task) {
	let cursor = 0;
	const workers = Array.from({ length: Math.min(concurrency, items.length) }, async () => {
		while (cursor < items.length) {
			const current = items[cursor++];
			await task(current);
		}
	});
	await Promise.all(workers);
}

function formatErrorChain(error) {
	const parts = [];
	let current = error;
	for (let depth = 0; depth < 5 && current !== undefined && current !== null; depth += 1) {
		if (current instanceof Error) {
			parts.push(`${current.name}: ${current.message}`);
			current = current.cause;
		} else {
			parts.push(String(current));
			break;
		}
	}
	return parts.join(" <- ");
}

// Full-duplex stream endpoint multiplexed over a TCP socket.
// Retains zero historical frames after read/close/abort; remoteClose preserves unread queued frames (EOF).
function createMultiplexedStream(peerId, streamId, socket, onCleanup) {
	const queue = [];
	const readers = [];
	let closed = false;
	let abortedError;

	const failWaiters = (error) => {
		while (readers.length > 0) {
			const waiter = readers.shift();
			waiter.reject(error);
		}
	};

	const cleanupAndDrain = () => {
		queue.length = 0;
		onCleanup(streamId);
	};

	const api = {
		peerId,
		pushFrame(bytes) {
			if (closed || abortedError !== undefined) return;
			const waiter = readers.shift();
			if (waiter !== undefined) {
				waiter.resolve(bytes);
				return;
			}
			queue.push(bytes);
		},
		remoteClose() {
			if (closed) return;
			closed = true;
			failWaiters(new TypeError("R10_TCP_STREAM_CLOSED"));
			onCleanup(streamId);
		},
		remoteAbort(message) {
			if (abortedError !== undefined) return;
			closed = true;
			abortedError = new TypeError(message || "R10_TCP_STREAM_ABORTED");
			failWaiters(abortedError);
			cleanupAndDrain();
		},
		stream: Object.freeze({
			peerId,
			abort: (reason) => {
				if (abortedError !== undefined) return;
				closed = true;
				const message = reason instanceof Error ? reason.message : "R10_TCP_STREAM_LOCAL_ABORT";
				abortedError = new TypeError(message);
				failWaiters(abortedError);
				sendFrame(socket, FRAME_SNAP_ABORT, { message, streamId });
				cleanupAndDrain();
			},
			close: () => {
				if (!closed) {
					closed = true;
					failWaiters(new TypeError("R10_TCP_STREAM_CLOSED"));
					sendFrame(socket, FRAME_SNAP_CLOSE, { streamId });
					cleanupAndDrain();
				} else {
					queue.length = 0;
				}
				return Promise.resolve();
			},
			read: (maxBytes, readOptions) => {
				const signal = readOptions?.signal;
				if (signal?.aborted) return Promise.reject(signal.reason ?? new TypeError("R10_TCP_STREAM_READ_ABORTED"));
				if (abortedError !== undefined) return Promise.reject(abortedError);
				if (queue.length > 0) {
					const frame = queue.shift();
					if (frame.byteLength > maxBytes) {
						api.stream.abort(new TypeError("R10_SNAPSHOT_FRAME_EXCEEDS_MAX"));
						return Promise.reject(new TypeError("R10_SNAPSHOT_FRAME_EXCEEDS_MAX"));
					}
					return Promise.resolve(frame);
				}
				if (closed) return Promise.reject(new TypeError("R10_TCP_STREAM_CLOSED"));
				return new Promise((resolvePromise, rejectPromise) => {
					const onAbort = () => {
						const index = readers.indexOf(entry);
						if (index >= 0) readers.splice(index, 1);
						rejectPromise(signal?.reason ?? new TypeError("R10_TCP_STREAM_READ_ABORTED"));
					};
					const entry = {
						resolve: (frame) => {
							signal?.removeEventListener("abort", onAbort);
							if (frame.byteLength > maxBytes) {
								api.stream.abort(new TypeError("R10_SNAPSHOT_FRAME_EXCEEDS_MAX"));
								rejectPromise(new TypeError("R10_SNAPSHOT_FRAME_EXCEEDS_MAX"));
								return;
							}
							resolvePromise(frame);
						},
						reject: (error) => {
							signal?.removeEventListener("abort", onAbort);
							rejectPromise(error);
						},
					};
					signal?.addEventListener("abort", onAbort, { once: true });
					readers.push(entry);
				});
			},
			write: (bytes, writeOptions) => {
				const signal = writeOptions?.signal;
				if (signal?.aborted) return Promise.reject(signal.reason ?? new TypeError("R10_TCP_STREAM_WRITE_ABORTED"));
				if (abortedError !== undefined) return Promise.reject(abortedError);
				if (closed) return Promise.reject(new TypeError("R10_TCP_STREAM_CLOSED"));
				const ok = sendFrame(socket, FRAME_SNAP_DATA, { streamId }, bytes);
				if (!ok) return Promise.reject(new TypeError("R10_TCP_SOCKET_CLOSED"));
				return Promise.resolve();
			},
		}),
	};
	return api;
}

function connectTcp(host, port) {
	return new Promise((resolvePromise, rejectPromise) => {
		const socket = createConnection({ host, port });
		socket.setNoDelay(true);
		const onInitialError = (error) => rejectPromise(error);
		socket.once("error", onInitialError);
		socket.once("connect", () => {
			socket.off("error", onInitialError);
			socket.on("error", () => undefined);
			resolvePromise(socket);
		});
	});
}

function parseChildArgs() {
	const argv = process.argv.slice(3);
	const flag = (name) => {
		const index = argv.indexOf(`--${name}`);
		return index >= 0 ? argv[index + 1] : undefined;
	};
	return Object.freeze({
		identityOffset: flag("identity-offset") === undefined ? 0 : Number(flag("identity-offset")),
		objectId: required(flag("object-id"), "R10_CHILD_OBJECT_ID_REQUIRED"),
		relayHost: flag("relay-host") ?? "127.0.0.1",
		relayPort: Number(required(flag("relay-port"), "R10_CHILD_RELAY_PORT_REQUIRED")),
		runDirectory: required(flag("run-dir"), "R10_CHILD_RUN_DIR_REQUIRED"),
		shardIndex: flag("shard-index") === undefined ? -1 : Number(flag("shard-index")),
		storageLayout: flag("storage-layout") ?? "legacy",
		writerIndices:
			flag("writer-indices") === undefined
				? []
				: flag("writer-indices")
						.split(",")
						.filter((part) => part.length > 0)
						.map((part) => Number(part)),
		writers: Number(required(flag("writers"), "R10_CHILD_WRITERS_REQUIRED")),
		zoneBundlePath: required(flag("zone-bundle"), "R10_CHILD_ZONE_BUNDLE_REQUIRED"),
	});
}

/**
 * Process #1: Dedicated Creator OS process (`--expose-gc`), isolated from all 63 writers.
 */
async function runCreatorProcess() {
	const args = parseChildArgs();
	const cpuStart = process.cpuUsage();

	/* eslint-disable import/no-unresolved -- Worker resolves built workspace subpaths via workspacePackageImportHook. */
	const { ed25519 } = await import("@noble/curves/ed25519.js");
	const { decodeCanonical, encodeCanonical, hashDomain } = await import("@ts-drp/canonical");
	const { createRecoverableFinalitySigner } = await import("@ts-drp/keychain/finality");
	const { createV3RoomCreatorInviteMaterial, createV3RoomSession, waitForV3RoomStartupForDiagnostics } = await import(
		"@ts-drp/node/v3-room"
	);
	const { createNodeRoomHeadAuthority } = await import("@ts-drp/storage-node/room-head");
	const storageNodeHostModule = await import("@ts-drp/storage-node/v3-room-host");
	const { Message, V3Envelope } = await import("@ts-drp/types");
	/* eslint-enable import/no-unresolved */

	const { createV3ZoneApplication, GRID_ZONE_ROOM_PARAMETERS, GRID_ZONE_STATE_LIMIT_BYTES } = await import(
		pathToFileURL(args.zoneBundlePath).href
	);
	const { decodeBinaryAclV4, encodeBinaryAclV4 } = await import(
		pathToFileURL(resolve(REPOSITORY_ROOT, "packages/protocol-v3/dist/src/binary-acl-v4.js")).href
	);
	const { encodeCompactFrontiers } = await import(
		pathToFileURL(resolve(REPOSITORY_ROOT, "packages/protocol-v3/dist/src/compact-frontiers.js")).href
	);
	const { decodeColumnarSnapshotV2, encodeColumnarSnapshotV2 } = await import(
		pathToFileURL(resolve(REPOSITORY_ROOT, "packages/protocol-v3/dist/src/columnar-snapshot-v2.js")).href
	);
	const { buildAuthorSequenceVector, encodeAuthorSequenceVector } = await import(
		pathToFileURL(resolve(REPOSITORY_ROOT, "packages/node/dist/src/internal/author-sequence-vector.js")).href
	);

	const R10_MAINTENANCE_PROOF_LIMIT_BYTES = 4_194_304;
	const R10_ORDINARY_PROOF_LIMIT_BYTES = 1_310_720;
	let peakMaintenanceProofBytes = 0;
	let peakOrdinaryProofBytes = 0;
	let peakMaintenanceProofEpoch = -1;
	let peakOrdinaryProofEpoch = -1;
	let proofExhaustions = 0;
	let speculativeLullCommits = 0;
	let speculativeLullAborts = 0;
	let retirementSelections = 0;
	let issuanceBookObservations = 0;

	const previousObserver = Reflect.get(globalThis, "__warmProofEvent");
	Reflect.set(globalThis, "__warmProofEvent", (event) => {
		if (event === null || typeof event !== "object") return;
		const kind = event.kind;
		if (kind === "creator-issuance-maintenance-book") {
			issuanceBookObservations += 1;
			if (event.outcome !== "charged") proofExhaustions += 1;
			const charged = Number(event.chargedBytes ?? 0);
			const maxBytes = Number(event.maxBytes ?? 0);
			if (maxBytes === R10_MAINTENANCE_PROOF_LIMIT_BYTES) {
				if (charged > peakMaintenanceProofBytes) {
					peakMaintenanceProofBytes = charged;
					peakMaintenanceProofEpoch = Number(event.epoch ?? peakMaintenanceProofEpoch);
				}
			} else if (maxBytes === R10_ORDINARY_PROOF_LIMIT_BYTES) {
				if (charged > peakOrdinaryProofBytes) {
					peakOrdinaryProofBytes = charged;
					peakOrdinaryProofEpoch = Number(event.epoch ?? peakOrdinaryProofEpoch);
				}
			}
		} else if (kind === "ordinary-readiness-source-upgrade" && event.outcome === "captured") {
			const charged = Number(event.chargedBytes ?? 0);
			if (charged > peakOrdinaryProofBytes) {
				peakOrdinaryProofBytes = charged;
				peakOrdinaryProofEpoch = Number(event.epoch ?? peakOrdinaryProofEpoch);
			}
		} else if (kind === "closed-retirement-selection") {
			retirementSelections += 1;
			const charged = Number(event.proofChargedBytes ?? 0);
			if (charged > peakMaintenanceProofBytes) {
				peakMaintenanceProofBytes = charged;
				peakMaintenanceProofEpoch = Number(event.epoch ?? peakMaintenanceProofEpoch);
			}
		} else if (kind === "recovery-pool-lull-speculative-commit") {
			speculativeLullCommits += 1;
		} else if (kind === "recovery-pool-lull-speculative-abort") {
			speculativeLullAborts += 1;
		}
	});

	const identities = buildIdentities(ed25519, args.writers, args.identityOffset);
	const creatorId = required(identities[0]);
	const roster = Object.freeze(identities.map(({ author, peerId }, order) => Object.freeze({ author, order, peerId })));
	const nonCreatorPeerIds = Object.freeze(identities.slice(1).map((identity) => identity.peerId));

	const latchedAclObject = Object.freeze({
		epoch: 0,
		kind: "drp-v3-latched-acl",
		members: Object.freeze(
			identities
				.map(({ author }, index) =>
					Object.freeze({
						author,
						finalityKey: index === 0 ? author : null,
						groups: Object.freeze(index === 0 ? ["admin", "finality", "writer"] : ["writer"]),
					})
				)
				.sort((left, right) => (left.author < right.author ? -1 : 1))
		),
		objectId: args.objectId,
		permissionless: false,
		version: 3,
	});
	const exactCanonicalLatchedAclBytes = encodeCanonical(latchedAclObject);
	const binaryAclV4Bytes = encodeBinaryAclV4(latchedAclObject);
	const decodedBinaryAclV4 = decodeBinaryAclV4(binaryAclV4Bytes);
	if (!decodedBinaryAclV4.ok) {
		throw new TypeError(`R10_BINARY_ACL_V4_DECODE_FAILED:${decodedBinaryAclV4.reason}`);
	}
	const sortedAuthors = Object.freeze(latchedAclObject.members.map((member) => member.author));
	const carrierTelemetry = {
		aclV3Bytes: exactCanonicalLatchedAclBytes.byteLength,
		aclV4Bytes: binaryAclV4Bytes.byteLength,
		frontiersV3Bytes: 0,
		frontiersV4Bytes: 0,
		lastSnapshotV1Bytes: 0,
		lastSnapshotV2Bytes: 0,
		lastSvV2FrameBytes: 0,
		totalSnapshotV1Bytes: 0,
		totalSnapshotV2Bytes: 0,
		verifiedColumnarEpochs: 0,
	};

	const creatorBootstrapRoster = args.writers <= 64 ? roster : Object.freeze(roster.slice(0, 64));
	const genesisApplication = createV3ZoneApplication(creatorBootstrapRoster, creatorId.peerId, creatorId.author);
	const exactCanonicalApplicationStateBytes = required(genesisApplication.migration).canonicalStateBytes(
		genesisApplication.projectAcceptedOperations({ authenticatedBase: undefined, currentEpochOperations: [] })
	);
	const signers = [{ publicKey: creatorId.author, signerId: "creator" }];
	const creatorInvite = await createV3RoomCreatorInviteMaterial({
		blueprintDigest: required(genesisApplication.catalog.blueprintDigests[0]),
		exactCanonicalApplicationStateBytes,
		exactCanonicalLatchedAclBytes,
		exactCanonicalParametersCarrierBytes: encodeCanonical(GRID_ZONE_ROOM_PARAMETERS),
		exactCanonicalProfileBytes: encodeCanonical({
			cryptoSuiteId: "ed25519-sha256-v3",
			profileId: "creator-trusted-settlement-v1",
			quorum: 1,
			signers,
		}),
		exactCanonicalSignerSetBytes: encodeCanonical(signers),
		objectId: args.objectId,
		signGenesisAnchorDigest: (digest) => Promise.resolve(ed25519.sign(digest, creatorId.seed)),
	});

	const finality = await createRecoverableFinalitySigner({ seed: creatorId.seed });
	const socket = await connectTcp(args.relayHost, args.relayPort);

	const creatorAdmittedDigests = new Set();
	const creatorAdmittedDisplaced = new Set();
	const admissionWaiters = new Map();
	const inboundStreams = new Map();
	let creatorIngressHandler;
	let serverSnapshotHandler;
	let creatorCurrentEpoch = 0;
	let creatorPeer;

	const recordCreatorAdmission = (vertex) => {
		const digest = hex(vertex.digest);
		creatorAdmittedDigests.add(digest);
		const operation = vertex.operation;
		if (
			operation !== null &&
			typeof operation === "object" &&
			operation.action === "placeBlock" &&
			typeof operation.x === "number" &&
			operation.x < 0 &&
			typeof operation.id === "string"
		) {
			creatorAdmittedDisplaced.add(`${operation.id}@${operation.x}:${operation.y}`);
		}
		const waiters = admissionWaiters.get(digest);
		if (waiters !== undefined) {
			admissionWaiters.delete(digest);
			for (const waiter of waiters) waiter.resolve();
		}
	};

	const waitCreatorAdmission = (digest) => {
		if (creatorAdmittedDigests.has(digest)) return Promise.resolve();
		return new Promise((resolvePromise, rejectPromise) => {
			let set = admissionWaiters.get(digest);
			if (set === undefined) {
				set = new Set();
				admissionWaiters.set(digest, set);
			}
			const entry = {
				resolve: () => {
					clearTimeout(timer);
					resolvePromise();
				},
				reject: (error) => {
					clearTimeout(timer);
					rejectPromise(error);
				},
			};
			const timer = setTimeout(() => {
				set.delete(entry);
				if (set.size === 0) admissionWaiters.delete(digest);
				rejectPromise(new TypeError(`R10_CREATOR_ADMISSION_TIMEOUT:${digest.slice(0, 12)}`));
			}, 120_000);
			set.add(entry);
		});
	};

	const createServerSnapshotPort = () => ({
		localPeerId: creatorId.peerId,
		connectedPeers: () => nonCreatorPeerIds,
		close: () => {
			serverSnapshotHandler = undefined;
			for (const entry of [...inboundStreams.values()]) {
				entry.stream.abort(new TypeError("R10_SNAPSHOT_SERVER_CLOSED"));
			}
			inboundStreams.clear();
			return Promise.resolve();
		},
		open: () => Promise.reject(new TypeError("R10_SERVER_PORT_OPEN_UNUSED")),
		serve: (handler) => {
			serverSnapshotHandler = handler;
			return () => {
				if (serverSnapshotHandler === handler) serverSnapshotHandler = undefined;
			};
		},
	});

	const peerDirectory = join(args.runDirectory, "peer-0");
	const openCreator = async (reopen) => {
		mkdirSync(peerDirectory, { recursive: true });
		const storageHost = createR10StorageHost(storageNodeHostModule, peerDirectory, reopen, args.storageLayout);
		const floor = createNodeRoomHeadAuthority({
			filename: join(peerDirectory, "room-head.sqlite"),
			initialization: { kind: reopen ? "reopen" : "create" },
		});
		const application = createV3ZoneApplication(creatorBootstrapRoster, creatorId.peerId, creatorId.author);
		const networkNode = createLoopbackNetworkNode(creatorId.peerId, () => Promise.resolve(true));
		Reflect.set(networkNode, "createSnapshotChunkProtocolHost", createServerSnapshotPort);
		const room = await createV3RoomSession({
			application,
			storageHost,
			author: creatorId.author,
			creatorInvite,
			databaseName: creatorId.peerId,
			issuanceDatabaseName: creatorId.peerId,
			migrationDatabaseNamespace: creatorId.peerId,
			initialLogicalTime: 3,
			objectId: args.objectId,
			publicKeyBytes: creatorId.publicKey,
			roomHeadAuthority: floor,
			recoveryPoolScheduledLull: false,
			creatorFinalitySigner: finality.signer,
			onAcceptedVertex: recordCreatorAdmission,
			onProjection: () => undefined,
			signRegisteredVertexDigest: (digest) => Promise.resolve(ed25519.sign(digest, creatorId.seed)),
			openTransport: () => ({
				networkNode,
				close: () => {
					creatorIngressHandler = undefined;
					for (const set of admissionWaiters.values()) {
						for (const waiter of set) waiter.reject(new TypeError("R10_CREATOR_CLOSED_PENDING_ADMISSION"));
					}
					admissionWaiters.clear();
				},
				openEphemeral: () => {
					throw new TypeError("R10_EPHEMERAL_UNUSED");
				},
				requestRetainedHistory: () => undefined,
				setRetainedPublisher: () => undefined,
				setIngressHandler: (_topic, handler) => {
					creatorIngressHandler = handler;
				},
			}),
		});
		await waitForV3RoomStartupForDiagnostics(room);
		return { application, floor, open: true, room };
	};

	const closeCreator = async () => {
		if (creatorPeer === undefined || !creatorPeer.open) return;
		creatorPeer.open = false;
		await creatorPeer.room.close();
		await creatorPeer.floor.close();
	};

	const stateBytesOf = (peer) => required(peer.application.migration).canonicalStateBytes(peer.room.projection());
	const worldDigestOf = (peer) => hex(hashDomain("ts-drp/state/v3", stateBytesOf(peer)));

	const eld = monitorEventLoopDelay({ resolution: 10 });
	eld.enable();

	const proofStats = () =>
		Object.freeze({
			issuanceBookObservations,
			peakMaintenanceProofBytes,
			peakMaintenanceProofEpoch,
			peakOrdinaryProofBytes,
			peakOrdinaryProofEpoch,
			proofExhaustions,
			retirementSelections,
			speculativeLullAborts,
			speculativeLullCommits,
		});

	const rpcHandlers = {
		async init() {
			creatorPeer = await openCreator(false);
			return { creatorInvite };
		},
		async issueCreatorMove({ epoch }) {
			eld.reset();
			await required(creatorPeer).room.issue({ action: "placeBlock", ...blockFor(0, epoch) });
			return { ok: true };
		},
		verifyCreatorEpoch({ epoch, pendingDisplacedKeys }) {
			let recoveredThisEpoch = 0;
			for (const displacedKey of pendingDisplacedKeys) {
				if (!creatorAdmittedDisplaced.has(displacedKey)) {
					throw new TypeError(`R10_DISPLACED_REBASE_MISSING:${displacedKey}`);
				}
				creatorAdmittedDisplaced.delete(displacedKey);
				recoveredThisEpoch += 1;
			}
			creatorAdmittedDigests.clear();

			const creator = required(creatorPeer);
			const creatorStateBytes = stateBytesOf(creator);
			if (creatorStateBytes.byteLength > GRID_ZONE_STATE_LIMIT_BYTES) {
				throw new TypeError(`R10_STATE_BYTES_EXCEEDED:${creatorStateBytes.byteLength}`);
			}
			const decodedWorld = decodeCanonical(creatorStateBytes);
			if (!Array.isArray(decodedWorld?.blocks) || decodedWorld.blocks.length !== args.writers) {
				throw new TypeError(`R10_WORLD_BLOCKS_COUNT_INVALID:${String(decodedWorld?.blocks?.length)}`);
			}
			for (let index = 0; index < args.writers; index += 1) {
				const expected = blockFor(index, epoch);
				const actual = decodedWorld.blocks.find((entry) => entry.id === expected.id);
				if (
					actual === undefined ||
					actual.x !== expected.x ||
					actual.y !== expected.y ||
					actual.kind !== expected.kind
				) {
					throw new TypeError(`R10_WORLD_BLOCK_MISMATCH:epoch=${epoch}:writer=${index}`);
				}
			}
			const worldDigest = hex(hashDomain("ts-drp/state/v3", creatorStateBytes));
			const currentAnchorDigest =
				epoch === 0 ? creatorInvite.pinnedGenesisAnchorDigest : required(creator.room.authority()).anchorDigest;
			const blueprintDigest = required(genesisApplication.catalog.blueprintDigests[0]);
			const epochAcl = { ...latchedAclObject, epoch: epoch + 1 };
			const epochAclV4Decoded = decodeBinaryAclV4(encodeBinaryAclV4(epochAcl));
			if (!epochAclV4Decoded.ok) {
				throw new TypeError(`R10_EPOCH_ACL_V4_DECODE_FAILED:${String(epoch)}:${epochAclV4Decoded.reason}`);
			}
			const epochFrontiers = sortedAuthors.map((author) => [author, epoch, epoch + 1]);
			const frontiersV3 = encodeCanonical(epochFrontiers);
			const frontiersV4 = encodeCompactFrontiers({ acl: epochAclV4Decoded.acl, frontiers: epochFrontiers });
			const v1SnapshotBytes = encodeCanonical({
				acl: epochAcl,
				anchor: currentAnchorDigest,
				application: decodedWorld,
				archiveIndexRoot: currentAnchorDigest,
				blueprintDigest,
				epoch,
				kind: "drp-snapshot-payload",
				objectId: args.objectId,
				protocolMajor: 3,
				schemaVersion: 1,
			});
			const v2Snapshot = encodeColumnarSnapshotV2({
				acl: epochAcl,
				anchor: currentAnchorDigest,
				application: decodedWorld,
				archiveIndexRoot: currentAnchorDigest,
				blueprintDigest,
				epoch,
				frontiers: epochFrontiers,
				objectId: args.objectId,
			});
			const v2Decoded = decodeColumnarSnapshotV2(v2Snapshot.compressedBytes, {
				expectedAclDigest: v2Snapshot.canonicalAclV3Digest,
				expectedPayloadDigest: v2Snapshot.payloadDigest,
				expectedStateDigest: worldDigest,
				maxDecompressedBytes: 16 * 1024 * 1024,
			});
			if (!v2Decoded.ok) {
				throw new TypeError(`R10_COLUMNAR_SNAPSHOT_V2_DECODE_FAILED:epoch=${epoch}:${v2Decoded.reason}`);
			}
			if (v2Decoded.snapshot.binaryAclV4?.aclDigest !== v2Snapshot.binaryAclV4Digest) {
				throw new TypeError(`R10_COLUMNAR_SNAPSHOT_V2_ACL_V4_MISMATCH:epoch=${epoch}`);
			}
			const decodedFrontiers = v2Decoded.snapshot.compactFrontiers;
			if (decodedFrontiers === null || decodedFrontiers.entries.length !== epochFrontiers.length) {
				throw new TypeError(`R10_COLUMNAR_SNAPSHOT_V2_FRONTIERS_MISSING:epoch=${epoch}`);
			}
			for (let fIdx = 0; fIdx < epochFrontiers.length; fIdx += 1) {
				const [expectedAuthor, expectedAdmEpoch, expectedSeq] = epochFrontiers[fIdx];
				const actualEntry = decodedFrontiers.entries[fIdx];
				if (
					actualEntry.author !== expectedAuthor ||
					actualEntry.admissionEpoch !== expectedAdmEpoch ||
					actualEntry.admittedAuthorSequence !== expectedSeq
				) {
					throw new TypeError(`R10_COLUMNAR_SNAPSHOT_V2_FRONTIER_MISMATCH:epoch=${epoch}:idx=${fIdx}`);
				}
			}
			const heldSeqs = new Map(sortedAuthors.map((author) => [author, Array.from({ length: epoch + 1 }, (_, s) => s)]));
			const svV2 = buildAuthorSequenceVector({
				authors: sortedAuthors,
				epochAnchorDigest: currentAnchorDigest,
				heldSequencesByAuthor: heldSeqs,
				kind: "ask",
			});
			const svV2Frame = encodeAuthorSequenceVector(svV2);
			carrierTelemetry.frontiersV3Bytes = frontiersV3.byteLength;
			carrierTelemetry.frontiersV4Bytes = frontiersV4.byteLength;
			carrierTelemetry.lastSnapshotV1Bytes = v1SnapshotBytes.byteLength;
			carrierTelemetry.lastSnapshotV2Bytes = v2Snapshot.compressedBytes.byteLength;
			carrierTelemetry.lastSvV2FrameBytes = svV2Frame.byteLength;
			carrierTelemetry.totalSnapshotV1Bytes += v1SnapshotBytes.byteLength;
			carrierTelemetry.totalSnapshotV2Bytes += v2Snapshot.compressedBytes.byteLength;
			carrierTelemetry.verifiedColumnarEpochs += 1;
			return {
				carrierTelemetry: { ...carrierTelemetry },
				decodedWorld,
				epochRecord: {
					admittedMoves: args.writers,
					anchorDigest: currentAnchorDigest,
					epoch,
					recoveredDisplaced: recoveredThisEpoch,
					worldBytes: creatorStateBytes.byteLength,
					worldDigest,
				},
				recoveredThisEpoch,
				worldDigest,
			};
		},
		async transitionEpoch({ epoch, restart, worldDigest }) {
			const creator = required(creatorPeer);
			const sealStarted = performance.now();
			const sealed = await creator.room.sealEpoch();
			const sealMs = performance.now() - sealStarted;
			if (!sealed.ok || sealed.epoch !== epoch) {
				throw new TypeError(`R10_SEAL_FAILED:epoch=${epoch}:${JSON.stringify(sealed)}`);
			}

			const adoptStarted = performance.now();
			await creator.room.adoptCreatorSuccessor();
			const adoptMs = performance.now() - adoptStarted;

			const adoptedAuthority = required(creator.room.authority(), "R10_ADOPTED_AUTHORITY_MISSING");
			if (adoptedAuthority.epoch !== epoch + 1) {
				throw new TypeError(`R10_ADOPTED_EPOCH_MISMATCH:${adoptedAuthority.epoch}!=${epoch + 1}`);
			}
			creatorCurrentEpoch = adoptedAuthority.epoch;
			if (worldDigestOf(creator) !== worldDigest) {
				throw new TypeError(`R10_CREATOR_POST_ADOPT_DIGEST_MISMATCH:epoch=${epoch}`);
			}

			const lullStarted = performance.now();
			const lullResult = await creator.room.maintainRecoveryPool();
			const lullMs = performance.now() - lullStarted;
			let lullMaintained = false;
			if (lullResult.kind === "maintained") {
				lullMaintained = true;
			} else if (
				lullResult.kind === "not-needed" ||
				(adoptedAuthority.epoch < 3 && lullResult.kind === "deferred" && lullResult.reason === "unsupported")
			) {
				// Expected before the 2-rollback-generation + recovery-pool watermark is reached.
			} else {
				throw new TypeError(`R10_CREATOR_LULL_UNEXPECTED:epoch=${epoch}:${JSON.stringify(lullResult)}`);
			}

			let restarted = false;
			if (restart) {
				const expectedAuthority = creator.room.authority();
				await closeCreator();
				creatorPeer = await openCreator(true);
				if (worldDigestOf(creatorPeer) !== worldDigest) {
					throw new TypeError(`R10_CREATOR_RESTART_DIGEST_MISMATCH:epoch=${epoch}`);
				}
				const restartedAuth = required(creatorPeer.room.authority());
				if (
					restartedAuth.epoch !== expectedAuthority.epoch ||
					restartedAuth.anchorDigest !== expectedAuthority.anchorDigest
				) {
					throw new TypeError(`R10_CREATOR_RESTART_AUTHORITY_MISMATCH:epoch=${epoch}`);
				}
				restarted = true;
			}

			const activeCreator = required(creatorPeer);
			const exportStarted = performance.now();
			const offer = await activeCreator.room.exportCreatorSuccessor();
			const exportMs = performance.now() - exportStarted;
			const currencyStatement = activeCreator.room.currencyStatement?.() ?? null;
			return {
				adoptMs,
				adoptedAuthority,
				currencyStatement,
				exportMs,
				lullMaintained,
				lullMs,
				offer,
				restarted,
				sealMs,
			};
		},
		async samplePostGc() {
			const elP99Ms = eld.percentile(99) / 1e6;
			const memory = await postGcReading();
			const creatorDisk = directoryByteTotal(peerDirectory);
			return {
				cpuUsage: process.cpuUsage(cpuStart),
				creatorDisk,
				elP99Ms,
				memory,
				proofStats: proofStats(),
			};
		},
		async finalColdReopen() {
			const finalCreator = required(creatorPeer);
			const finalDigest = worldDigestOf(finalCreator);
			const finalAuthority = finalCreator.room.authority();
			await closeCreator();
			creatorPeer = await openCreator(true);
			if (worldDigestOf(creatorPeer) !== finalDigest) {
				throw new TypeError("R10_FINAL_CREATOR_COLD_REOPEN_DIGEST_MISMATCH");
			}
			const reopenedFinalAuth = creatorPeer.room.authority();
			if (
				reopenedFinalAuth?.epoch !== finalAuthority?.epoch ||
				reopenedFinalAuth?.anchorDigest !== finalAuthority?.anchorDigest
			) {
				throw new TypeError("R10_FINAL_CREATOR_COLD_REOPEN_AUTHORITY_MISMATCH");
			}
			return {
				creatorDisk: directoryByteTotal(peerDirectory),
				proofStats: proofStats(),
			};
		},
		async shutdown() {
			eld.disable();
			Reflect.set(globalThis, "__warmProofEvent", previousObserver);
			await closeCreator();
			return {
				cpuUsage: process.cpuUsage(cpuStart),
				proofStats: proofStats(),
			};
		},
	};

	const handleWirePub = async (header, payload) => {
		const handler = creatorIngressHandler;
		if (handler === undefined) {
			sendFrame(socket, FRAME_WIRE_PUB_ACK, { error: "R10_CREATOR_INGRESS_ABSENT", id: header.id, ok: false });
			return;
		}
		try {
			const message = Message.decode(payload);
			const envelope = V3Envelope.decode(message.data);
			const digest = hex(hashDomain("ts-drp/vertex/v3", envelope.canonicalPreimage));
			const decoded = decodeCanonical(envelope.canonicalPreimage);
			const vertexEpoch = typeof decoded?.epoch === "number" ? decoded.epoch : -1;
			const action = decoded?.operation?.action;
			const control = action === "$drp.author-fence.v1" || action === "join" || action === "causalJoin";
			const expectAdmission = !control && vertexEpoch === creatorCurrentEpoch;
			const ack = expectAdmission ? waitCreatorAdmission(digest) : Promise.resolve();
			handler(message);
			if (expectAdmission) await ack;
			sendFrame(socket, FRAME_WIRE_PUB_ACK, { id: header.id, ok: true });
		} catch (error) {
			sendFrame(socket, FRAME_WIRE_PUB_ACK, {
				error: error instanceof Error ? error.message : String(error),
				id: header.id,
				ok: false,
			});
		}
	};

	const handleSnapOpen = (header) => {
		const handler = serverSnapshotHandler;
		if (handler === undefined) {
			sendFrame(socket, FRAME_SNAP_ABORT, { message: "R10_SNAPSHOT_SERVER_ABSENT", streamId: header.streamId });
			return;
		}
		const endpoint = createMultiplexedStream(header.fromPeerId, header.streamId, socket, (id) => {
			inboundStreams.delete(id);
		});
		inboundStreams.set(header.streamId, endpoint);
		Promise.resolve()
			.then(() => handler(endpoint.stream))
			.then(
				() => endpoint.stream.close(),
				(error) => endpoint.stream.abort(error instanceof Error ? error : new Error(String(error)))
			);
	};

	attachFrameDecoder(socket, (type, header, payload) => {
		if (type === FRAME_RPC_REQ) {
			const handler = rpcHandlers[header.method];
			if (handler === undefined) {
				sendFrame(socket, FRAME_RPC_RES, { error: `R10_UNKNOWN_RPC:${header.method}`, id: header.id, ok: false });
				return;
			}
			Promise.resolve()
				.then(() => handler(decodeRpcValue(header.params)))
				.then(
					(result) => {
						sendFrame(socket, FRAME_RPC_RES, { id: header.id, ok: true, result: encodeRpcValue(result) });
						if (header.method === "shutdown") {
							socket.end(() => process.exit(0));
						}
					},
					(error) => {
						sendFrame(socket, FRAME_RPC_RES, {
							error: formatErrorChain(error),
							id: header.id,
							ok: false,
						});
					}
				);
			return;
		}
		if (type === FRAME_WIRE_PUB) {
			void handleWirePub(header, payload);
			return;
		}
		if (type === FRAME_SNAP_OPEN) {
			handleSnapOpen(header);
			return;
		}
		if (type === FRAME_SNAP_DATA) {
			inboundStreams.get(header.streamId)?.pushFrame(payload);
			return;
		}
		if (type === FRAME_SNAP_CLOSE) {
			inboundStreams.get(header.streamId)?.remoteClose();
			return;
		}
		if (type === FRAME_SNAP_ABORT) {
			inboundStreams.get(header.streamId)?.remoteAbort(header.message);
		}
	});

	socket.on("close", () => {
		process.exit(0);
	});

	sendFrame(socket, FRAME_HELLO, { peerIds: [creatorId.peerId], pid: process.pid, role: "creator" });
}

/**
 * Processes #2..#8: Writer-shard OS processes (`--expose-gc`), each hosting ~9 genuine writers.
 */
async function runWriterShardProcess() {
	const args = parseChildArgs();
	const cpuStart = process.cpuUsage();

	/* eslint-disable import/no-unresolved -- Worker resolves built workspace subpaths via workspacePackageImportHook. */
	const { ed25519 } = await import("@noble/curves/ed25519.js");
	const { encodeCanonical, hashDomain } = await import("@ts-drp/canonical");
	const { createV3RoomSession, waitForV3RoomStartupForDiagnostics } = await import("@ts-drp/node/v3-room");
	const { createNodeRoomHeadAuthority } = await import("@ts-drp/storage-node/room-head");
	const storageNodeHostModule = await import("@ts-drp/storage-node/v3-room-host");
	const { Message } = await import("@ts-drp/types");
	/* eslint-enable import/no-unresolved */

	const { createV3ZoneApplication } = await import(pathToFileURL(args.zoneBundlePath).href);

	const identities = buildIdentities(ed25519, args.writers, args.identityOffset);
	const creatorId = required(identities[0]);
	const localIdentities = args.writerIndices.map((index) => required(identities[index]));
	const socket = await connectTcp(args.relayHost, args.relayPort);

	const heldPeers = new Set();
	const publicationFailurePeers = new Set();
	const pendingPubAcks = new Map();
	const clientStreams = new Map();
	const peersByIndex = new Map();
	let nextPubId = 1;
	let nextStreamId = 1;
	let creatorInvite;

	const publishOverTcp = (senderPeerId, topic, message) => {
		if (publicationFailurePeers.has(senderPeerId)) return Promise.resolve(false);
		if (heldPeers.has(senderPeerId)) return Promise.resolve(true);
		const wireBytes = Message.encode(message).finish();
		const id = nextPubId++;
		return new Promise((resolvePromise, rejectPromise) => {
			const timer = setTimeout(() => {
				pendingPubAcks.delete(id);
				rejectPromise(new TypeError(`R10_WIRE_PUB_ACK_TIMEOUT:shard=${args.shardIndex}:peer=${senderPeerId}`));
			}, 120_000);
			pendingPubAcks.set(id, {
				resolve: (ack) => {
					clearTimeout(timer);
					if (ack.ok) {
						resolvePromise(true);
					} else {
						resolvePromise(false);
					}
				},
				reject: (error) => {
					clearTimeout(timer);
					rejectPromise(error);
				},
			});
			const ok = sendFrame(socket, FRAME_WIRE_PUB, { id, senderPeerId, topic }, wireBytes);
			if (!ok) {
				clearTimeout(timer);
				pendingPubAcks.delete(id);
				resolvePromise(false);
			}
		});
	};

	const createClientSnapshotPort = (localPeerId) => ({
		localPeerId,
		connectedPeers: () => [creatorId.peerId],
		close: () => Promise.resolve(),
		serve: () => () => undefined,
		open: (targetPeerId, openOptions) => {
			if (openOptions?.signal?.aborted) {
				return Promise.reject(openOptions.signal.reason ?? new TypeError("R10_SNAPSHOT_OPEN_ABORTED"));
			}
			if (targetPeerId !== creatorId.peerId) {
				return Promise.reject(new TypeError(`R10_UNKNOWN_SNAPSHOT_PEER:${targetPeerId}`));
			}
			const streamId = `s${args.shardIndex}-${nextStreamId++}`;
			const endpoint = createMultiplexedStream(targetPeerId, streamId, socket, (id) => {
				clientStreams.delete(id);
			});
			clientStreams.set(streamId, endpoint);
			const ok = sendFrame(socket, FRAME_SNAP_OPEN, {
				fromPeerId: localPeerId,
				streamId,
				toPeerId: targetPeerId,
			});
			if (!ok) {
				clientStreams.delete(streamId);
				return Promise.reject(new TypeError("R10_TCP_SOCKET_CLOSED"));
			}
			return Promise.resolve(endpoint.stream);
		},
	});

	const peerDir = (index) => join(args.runDirectory, `peer-${index}`);

	const openPeer = async (identity, reopen) => {
		const directory = peerDir(identity.index);
		mkdirSync(directory, { recursive: true });
		const storageHost = createR10StorageHost(storageNodeHostModule, directory, reopen, args.storageLayout);
		const floor = createNodeRoomHeadAuthority({
			filename: join(directory, "room-head.sqlite"),
			initialization: { kind: reopen ? "reopen" : "create" },
		});
		const bootstrapMembers = Object.freeze([
			Object.freeze({ author: identity.author, order: 1, peerId: identity.peerId }),
		]);
		const application = createV3ZoneApplication(bootstrapMembers, creatorId.peerId, creatorId.author);
		const networkNode = createLoopbackNetworkNode(identity.peerId, (topic, message) =>
			publishOverTcp(identity.peerId, topic, message)
		);
		Reflect.set(networkNode, "createSnapshotChunkProtocolHost", () => createClientSnapshotPort(identity.peerId));
		const room = await createV3RoomSession({
			application,
			storageHost,
			author: identity.author,
			creatorInvite: required(creatorInvite, "R10_SHARD_INVITE_MISSING"),
			databaseName: identity.peerId,
			issuanceDatabaseName: identity.peerId,
			migrationDatabaseNamespace: identity.peerId,
			initialLogicalTime: 3,
			objectId: args.objectId,
			publicKeyBytes: identity.publicKey,
			roomHeadAuthority: floor,
			recoveryPoolScheduledLull: false,
			onAcceptedVertex: () => undefined,
			onProjection: () => undefined,
			signRegisteredVertexDigest: (digest) => Promise.resolve(ed25519.sign(digest, identity.seed)),
			openTransport: () => ({
				networkNode,
				close: () => undefined,
				openEphemeral: () => {
					throw new TypeError("R10_EPHEMERAL_UNUSED");
				},
				requestRetainedHistory: () => undefined,
				setRetainedPublisher: () => undefined,
				setIngressHandler: () => undefined,
			}),
		});
		await waitForV3RoomStartupForDiagnostics(room);
		return { application, directory, floor, identity, open: true, room };
	};

	const closePeer = async (peer) => {
		if (peer === undefined || !peer.open) return;
		peer.open = false;
		await peer.room.close();
		await peer.floor.close();
	};

	const stateBytesOf = (peer) => required(peer.application.migration).canonicalStateBytes(peer.room.projection());
	const worldDigestOf = (peer) => hex(hashDomain("ts-drp/state/v3", stateBytesOf(peer)));

	// Per-OS-process serializer for snapshot-transfer.ts's process-global `activeScopePeers` Set,
	// while overlapping reopen + recovery-pool maintenance inside this shard AND running all 7
	// writer shards in true parallel across OS processes.
	let snapshotPullQueue = Promise.resolve();
	const withSnapshotPullSlot = (fn) => {
		const next = snapshotPullQueue.then(fn, fn);
		snapshotPullQueue = next.then(
			() => undefined,
			() => undefined
		);
		return next;
	};

	const syncOneWriter = async (peer, params, displacedMap, metrics) => {
		const t0 = performance.now();
		await withSnapshotPullSlot(() =>
			peer.room.installCreatorSuccessor({
				...(params.currencyStatement === null ? {} : { currency: params.currencyStatement }),
				offer: params.offer,
				peers: [creatorId.peerId],
			})
		);
		if (params.currencyStatement !== null && peer.room.confirmCurrent !== undefined) {
			await peer.room.confirmCurrent(params.currencyStatement);
		}
		const t1 = performance.now();
		metrics.installLatenciesMs.push(t1 - t0);
		await peer.room.maintainRecoveryPool();
		metrics.lullLatenciesMs.push(performance.now() - t1);

		const peerAuth = required(peer.room.authority());
		if (peerAuth.epoch !== params.epoch + 1 || peerAuth.anchorDigest !== params.adoptedAuthority.anchorDigest) {
			throw new TypeError(`R10_WRITER_AUTHORITY_MISMATCH:peer=${peer.identity.index}:epoch=${params.epoch + 1}`);
		}
		const displacedBlock = displacedMap.get(peer.identity.index);
		const expectedDigest =
			displacedBlock === undefined
				? params.worldDigest
				: hex(
						hashDomain(
							"ts-drp/state/v3",
							encodeCanonical({
								...params.decodedWorld,
								blocks: params.decodedWorld.blocks.map((entry) =>
									entry.id === displacedBlock.id ? { ...entry, ...displacedBlock } : entry
								),
							})
						)
					);
		if (worldDigestOf(peer) !== expectedDigest) {
			metrics.digestMismatches += 1;
		}
	};

	const rpcHandlers = {
		async init(params) {
			creatorInvite = params.creatorInvite;
			for (const identity of localIdentities) {
				peersByIndex.set(identity.index, await openPeer(identity, false));
			}
			return { opened: localIdentities.length };
		},
		async issueEpochMoves({ epoch }) {
			let issued = 0;
			for (const identity of localIdentities) {
				const peer = required(peersByIndex.get(identity.index));
				await peer.room.issue({ action: "placeBlock", ...blockFor(identity.index, epoch) });
				issued += 1;
			}
			return { issued };
		},
		async prepareOfflineCohort({ cohortSpecs, epoch }) {
			for (const spec of cohortSpecs) {
				const peer = required(peersByIndex.get(spec.writerIndex));
				if (spec.displacedBlock !== null) {
					if (spec.pending) publicationFailurePeers.add(peer.identity.peerId);
					else heldPeers.add(peer.identity.peerId);
					const issuePromise = peer.room.issue({ action: "placeBlock", ...spec.displacedBlock });
					if (spec.pending) {
						const rejected = await issuePromise.then(
							() => false,
							() => true
						);
						if (!rejected) {
							throw new TypeError(`R10_PENDING_PUBLICATION_MUST_REJECT:epoch=${epoch}:writer=${spec.writerIndex}`);
						}
					} else {
						await issuePromise;
					}
				}
			}
			for (const spec of cohortSpecs) {
				await closePeer(required(peersByIndex.get(spec.writerIndex)));
			}
			return { closed: cohortSpecs.length };
		},
		async syncShardWriters(params) {
			const metrics = {
				digestMismatches: 0,
				installLatenciesMs: [],
				lullLatenciesMs: [],
				offlineReturns: 0,
				reopenLatenciesMs: [],
			};
			const displacedMap = new Map(params.displacedEntries);
			const offlineSet = new Set(params.offlineWriterIndices);
			for (const writerIndex of params.offlineWriterIndices) {
				const identity = required(identities[writerIndex]);
				heldPeers.delete(identity.peerId);
				publicationFailurePeers.delete(identity.peerId);
			}
			// Schedule offline cohort writers first so their reopen + displaced rebase overlaps with
			// online writers in the same shard with zero inter-wave idle barrier across shards.
			const orderedIndices = [...params.offlineWriterIndices, ...params.onlineWriterIndices];
			await runPool(orderedIndices, params.installConcurrency, async (writerIndex) => {
				if (offlineSet.has(writerIndex)) {
					const identity = required(identities[writerIndex]);
					const r0 = performance.now();
					const reopened = await openPeer(identity, true);
					metrics.reopenLatenciesMs.push(performance.now() - r0);
					peersByIndex.set(writerIndex, reopened);
					await syncOneWriter(reopened, params, displacedMap, metrics);
					metrics.offlineReturns += 1;
				} else {
					await syncOneWriter(required(peersByIndex.get(writerIndex)), params, displacedMap, metrics);
				}
			});
			return metrics;
		},
		async samplePostGc() {
			const memory = await postGcReading();
			return {
				cpuUsage: process.cpuUsage(cpuStart),
				memory,
				shardIndex: args.shardIndex,
				writerCount: localIdentities.length,
			};
		},
		async shutdown() {
			const results = await Promise.allSettled([...peersByIndex.values()].map((peer) => closePeer(peer)));
			const failures = results.filter((entry) => entry.status === "rejected");
			if (failures.length > 0) {
				throw new AggregateError(
					failures.map((entry) => entry.reason),
					`R10_SHARD_CLEANUP_FAILED:${args.shardIndex}:${failures.length}`
				);
			}
			return {
				cpuUsage: process.cpuUsage(cpuStart),
				shardIndex: args.shardIndex,
			};
		},
	};

	attachFrameDecoder(socket, (type, header, payload) => {
		if (type === FRAME_RPC_REQ) {
			const handler = rpcHandlers[header.method];
			if (handler === undefined) {
				sendFrame(socket, FRAME_RPC_RES, { error: `R10_UNKNOWN_RPC:${header.method}`, id: header.id, ok: false });
				return;
			}
			Promise.resolve()
				.then(() => handler(decodeRpcValue(header.params)))
				.then(
					(result) => {
						sendFrame(socket, FRAME_RPC_RES, { id: header.id, ok: true, result: encodeRpcValue(result) });
						if (header.method === "shutdown") {
							socket.end(() => process.exit(0));
						}
					},
					(error) => {
						sendFrame(socket, FRAME_RPC_RES, {
							error: formatErrorChain(error),
							id: header.id,
							ok: false,
						});
					}
				);
			return;
		}
		if (type === FRAME_WIRE_PUB_ACK) {
			const waiter = pendingPubAcks.get(header.id);
			if (waiter !== undefined) {
				pendingPubAcks.delete(header.id);
				waiter.resolve(header);
			}
			return;
		}
		if (type === FRAME_SNAP_DATA) {
			clientStreams.get(header.streamId)?.pushFrame(payload);
			return;
		}
		if (type === FRAME_SNAP_CLOSE) {
			clientStreams.get(header.streamId)?.remoteClose();
			return;
		}
		if (type === FRAME_SNAP_ABORT) {
			clientStreams.get(header.streamId)?.remoteAbort(header.message);
		}
	});

	socket.on("close", () => {
		for (const waiter of pendingPubAcks.values()) {
			waiter.reject(new TypeError("R10_SHARD_TCP_CLOSED"));
		}
		pendingPubAcks.clear();
		for (const stream of clientStreams.values()) {
			stream.remoteAbort("R10_SHARD_TCP_CLOSED");
		}
		clientStreams.clear();
		process.exit(0);
	});

	sendFrame(socket, FRAME_HELLO, {
		peerIds: localIdentities.map((identity) => identity.peerId),
		pid: process.pid,
		role: "shard",
		shardIndex: args.shardIndex,
	});
}

// Lightweight Coordinator Loopback TCP Wire Relay Hub.
// Routes raw protobuf `WIRE_PUB` frames and raw `SnapshotChunkProtocolPort` frames across OS processes
// while retaining zero historical payloads.
async function startRelayHub(relayHost, relayPort, expectedShards) {
	let creatorSocket;
	const shardSockets = new Map();
	const allSockets = new Set();
	const pendingRpcs = new Map();
	const pendingPubAcks = new Map();
	const activeSnapStreams = new Map();
	let nextRpcId = 1;
	let nextHubPubId = 1;
	const wireStats = {
		snapBytes: 0,
		snapFrames: 0,
		snapStreamsOpened: 0,
		wirePubBytes: 0,
		wirePubFrames: 0,
	};

	let readyResolve;
	let readyReject;
	const allConnected = new Promise((resolvePromise, rejectPromise) => {
		readyResolve = resolvePromise;
		readyReject = rejectPromise;
	});
	// Prevent unhandledRejection if failAll() fires before the caller reaches `await hub.allConnected`.
	allConnected.catch(() => undefined);

	const checkReady = () => {
		if (creatorSocket !== undefined && shardSockets.size === expectedShards) {
			readyResolve();
		}
	};

	const server = createServer((socket) => {
		socket.setNoDelay(true);
		socket.on("error", () => undefined);
		allSockets.add(socket);
		let role = "unknown";
		let shardIndex = -1;

		attachFrameDecoder(socket, (type, header, payload) => {
			if (type === FRAME_HELLO) {
				role = header.role;
				if (role === "creator") {
					creatorSocket = socket;
				} else if (role === "shard") {
					shardIndex = header.shardIndex;
					shardSockets.set(shardIndex, socket);
				}
				checkReady();
				return;
			}
			if (type === FRAME_RPC_RES) {
				const pending = pendingRpcs.get(header.id);
				if (pending !== undefined) {
					pendingRpcs.delete(header.id);
					if (header.ok) {
						pending.resolve(decodeRpcValue(header.result));
					} else {
						pending.reject(new Error(header.error || "R10_RPC_FAILED"));
					}
				}
				return;
			}
			if (type === FRAME_WIRE_PUB) {
				wireStats.wirePubFrames += 1;
				wireStats.wirePubBytes += payload.byteLength;
				if (creatorSocket === undefined || creatorSocket.destroyed) {
					sendFrame(socket, FRAME_WIRE_PUB_ACK, { error: "R10_CREATOR_SOCKET_ABSENT", id: header.id, ok: false });
					return;
				}
				const hubPubId = nextHubPubId++;
				pendingPubAcks.set(hubPubId, { originalId: header.id, shardSocket: socket });
				sendFrame(
					creatorSocket,
					FRAME_WIRE_PUB,
					{ id: hubPubId, senderPeerId: header.senderPeerId, topic: header.topic },
					payload
				);
				return;
			}
			if (type === FRAME_WIRE_PUB_ACK) {
				const pending = pendingPubAcks.get(header.id);
				if (pending !== undefined) {
					pendingPubAcks.delete(header.id);
					sendFrame(pending.shardSocket, FRAME_WIRE_PUB_ACK, {
						error: header.error,
						id: pending.originalId,
						ok: header.ok,
					});
				}
				return;
			}
			if (type === FRAME_SNAP_OPEN) {
				wireStats.snapStreamsOpened += 1;
				if (creatorSocket === undefined || creatorSocket.destroyed) {
					sendFrame(socket, FRAME_SNAP_ABORT, {
						message: "R10_CREATOR_SOCKET_ABSENT",
						streamId: header.streamId,
					});
					return;
				}
				activeSnapStreams.set(header.streamId, { shardSocket: socket });
				sendFrame(creatorSocket, FRAME_SNAP_OPEN, header);
				return;
			}
			if (type === FRAME_SNAP_DATA) {
				wireStats.snapFrames += 1;
				wireStats.snapBytes += payload.byteLength;
				const route = activeSnapStreams.get(header.streamId);
				if (route === undefined) return;
				const target = role === "creator" ? route.shardSocket : creatorSocket;
				if (target !== undefined && !target.destroyed) {
					sendFrame(target, FRAME_SNAP_DATA, header, payload);
				}
				return;
			}
			if (type === FRAME_SNAP_CLOSE || type === FRAME_SNAP_ABORT) {
				const route = activeSnapStreams.get(header.streamId);
				if (route === undefined) return;
				activeSnapStreams.delete(header.streamId);
				const target = role === "creator" ? route.shardSocket : creatorSocket;
				if (target !== undefined && !target.destroyed) {
					sendFrame(target, type, header);
				}
			}
		});

		socket.on("close", () => {
			allSockets.delete(socket);
			if (role === "creator") {
				creatorSocket = undefined;
				for (const [id, pending] of pendingPubAcks) {
					sendFrame(pending.shardSocket, FRAME_WIRE_PUB_ACK, {
						error: "R10_CREATOR_DISCONNECTED",
						id: pending.originalId,
						ok: false,
					});
					pendingPubAcks.delete(id);
				}
				for (const [streamId, route] of activeSnapStreams) {
					sendFrame(route.shardSocket, FRAME_SNAP_ABORT, {
						message: "R10_CREATOR_DISCONNECTED",
						streamId,
					});
					activeSnapStreams.delete(streamId);
				}
			} else if (role === "shard") {
				shardSockets.delete(shardIndex);
			}
		});
	});

	await new Promise((resolvePromise, rejectPromise) => {
		server.once("error", rejectPromise);
		server.listen(relayPort, relayHost, () => resolvePromise());
	});

	const address = server.address();
	if (address === null || typeof address === "string") {
		throw new TypeError("R10_RELAY_ADDRESS_INVALID");
	}

	let fatalError;
	const callRpc = (socket, method, params = {}, timeoutMs = 240_000) => {
		if (fatalError !== undefined) {
			return Promise.reject(fatalError);
		}
		if (socket === undefined || socket.destroyed) {
			return Promise.reject(new TypeError(`R10_RPC_SOCKET_UNAVAILABLE:${method}`));
		}
		const id = nextRpcId++;
		return new Promise((resolvePromise, rejectPromise) => {
			const timer = setTimeout(() => {
				pendingRpcs.delete(id);
				rejectPromise(new TypeError(`R10_RPC_TIMEOUT:${method}`));
			}, timeoutMs);
			pendingRpcs.set(id, {
				resolve: (value) => {
					clearTimeout(timer);
					resolvePromise(value);
				},
				reject: (error) => {
					clearTimeout(timer);
					rejectPromise(error);
				},
			});
			const ok = sendFrame(socket, FRAME_RPC_REQ, { id, method, params: encodeRpcValue(params) });
			if (!ok) {
				clearTimeout(timer);
				pendingRpcs.delete(id);
				rejectPromise(new TypeError(`R10_RPC_WRITE_FAILED:${method}`));
			}
		});
	};

	const failAll = (error) => {
		if (fatalError === undefined) {
			fatalError = error;
		}
		readyReject(fatalError);
		for (const [id, pending] of pendingRpcs) {
			pendingRpcs.delete(id);
			pending.reject(fatalError);
		}
	};

	const close = async () => {
		for (const socket of allSockets) {
			socket.destroy();
		}
		allSockets.clear();
		await new Promise((done) => server.close(() => done()));
	};

	return Object.freeze({
		allConnected,
		callCreator: (method, params, timeoutMs) => callRpc(creatorSocket, method, params, timeoutMs),
		callShard: (shardIndex, method, params, timeoutMs) =>
			callRpc(shardSockets.get(shardIndex), method, params, timeoutMs),
		close,
		failAll,
		host: address.address,
		port: address.port,
		wireStats: () => Object.freeze({ ...wireStats }),
	});
}

function waitChildExit(child, timeoutMs) {
	if (child.exitCode !== null || child.signalCode !== null) {
		return Promise.resolve({ code: child.exitCode, signal: child.signalCode });
	}
	return new Promise((resolvePromise) => {
		const timer = setTimeout(() => {
			resolvePromise(null);
		}, timeoutMs);
		child.once("exit", (code, signal) => {
			clearTimeout(timer);
			resolvePromise({ code, signal });
		});
	});
}

function sumMemories(entries) {
	let arrayBuffers = 0;
	let external = 0;
	let heapUsed = 0;
	let ownedBytes = 0;
	let rss = 0;
	for (const memory of entries) {
		arrayBuffers += memory.arrayBuffers;
		external += memory.external;
		heapUsed += memory.heapUsed;
		ownedBytes += memory.ownedBytes;
		rss += memory.rss;
	}
	return Object.freeze({ arrayBuffers, external, heapUsed, ownedBytes, rss });
}

// Orchestrates 1 dedicated Creator OS process + K Writer-shard OS processes (default 7 × 9 writers = 64 peers)
// connected over real loopback TCP sockets.
export async function runR10ShardedCoordinator(options) {
	const {
		abortSignal,
		evaluateR10Report,
		expectedWorkspaceImports,
		identityOffset = 0,
		installConcurrency,
		outPath,
		r10DisplacedPerEpoch,
		r10OfflineCohortSize,
		r10OlsSlope,
		r10SemanticDigest,
		r10Writers,
		relayHost,
		relayPort,
		remoteHosts,
		restartEvery,
		storageLayout,
		targetEpochs,
		verbose,
		writerShards,
	} = options;

	const BYTES_PER_MIB = 1024 * 1024;
	const startedAt = performance.now();
	const coordinatorCpuStart = process.cpuUsage();

	const shardPartitions = partitionWriterIndices(r10Writers, writerShards);
	const writerToShard = new Map();
	for (let shardIndex = 0; shardIndex < shardPartitions.length; shardIndex += 1) {
		for (const writerIndex of shardPartitions[shardIndex]) {
			writerToShard.set(writerIndex, shardIndex);
		}
	}

	const baseTmp = existsSync("/dev/shm") ? "/dev/shm" : tmpdir();
	const runDirectory = mkdtempSync(join(baseTmp, "ts-drp-r10-8proc-"));
	const bundledZonePath = join(runDirectory, "grid-v3-zone.mjs");

	const esbuild = await import("esbuild");
	await esbuild.build({
		bundle: true,
		entryPoints: [resolve(REPOSITORY_ROOT, "examples/grid/src/v3-zone.ts")],
		format: "esm",
		outfile: bundledZonePath,
		packages: "external",
		platform: "node",
	});

	const objectId = `creator:${createHash("sha256").update(`ts-drp-r10-64writer-sharded/v1\0${runDirectory}`).digest("hex").slice(0, 32)}`;

	const hub = await startRelayHub(relayHost, relayPort, writerShards);
	const importHook = workspacePackageImportHook({ expectedImports: expectedWorkspaceImports() });
	const runtimeFile = fileURLToPath(import.meta.url);

	const children = [];
	let shuttingDown = false;

	const spawnRoleChild = (role, extraArgs) => {
		const childArgs = [
			"--expose-gc",
			"--import=tsx",
			importHook,
			runtimeFile,
			role,
			"--relay-host",
			hub.host,
			"--relay-port",
			String(hub.port),
			"--run-dir",
			runDirectory,
			"--zone-bundle",
			bundledZonePath,
			"--object-id",
			objectId,
			"--writers",
			String(r10Writers),
			"--identity-offset",
			String(identityOffset),
			"--storage-layout",
			storageLayout,
			...extraArgs,
		];
		if (abortSignal?.aborted) {
			throw new Error("R10_SHARDED_ABORTED_BY_COORDINATOR");
		}
		const child = spawn(process.execPath, childArgs, {
			cwd: REPOSITORY_ROOT,
			env: process.env,
			stdio: ["ignore", "inherit", "inherit"],
		});
		children.push({ child, label: role, pid: child.pid });
		child.once("exit", (code, signal) => {
			if (!shuttingDown && (code !== 0 || signal !== null)) {
				hub.failAll(new Error(`R10_SHARDED_CHILD_EXITED_EARLY:${role}:code=${String(code)}:signal=${String(signal)}`));
			}
		});
		return child;
	};

	const onParentSignal = () => {
		shuttingDown = true;
		for (const entry of children) {
			if (entry.child.exitCode === null && entry.child.signalCode === null) {
				entry.child.kill("SIGKILL");
			}
		}
		process.exit(1);
	};
	const onExternalAbort = () => {
		shuttingDown = true;
		for (const entry of children) {
			if (entry.child.exitCode === null && entry.child.signalCode === null) {
				entry.child.kill("SIGTERM");
			}
		}
		hub.failAll(new Error("R10_SHARDED_ABORTED_BY_COORDINATOR"));
	};
	const registerOwnSignalHandlers = abortSignal === undefined;
	if (abortSignal !== undefined) {
		if (abortSignal.aborted) {
			onExternalAbort();
		} else {
			abortSignal.addEventListener("abort", onExternalAbort, { once: true });
		}
	}
	if (registerOwnSignalHandlers) {
		process.once("SIGINT", onParentSignal);
		process.once("SIGTERM", onParentSignal);
	}

	const sealLatenciesMs = [];
	const adoptLatenciesMs = [];
	const exportLatenciesMs = [];
	const lullLatenciesMs = [];
	const issueWaveLatenciesMs = [];
	const installWaveLatenciesMs = [];
	const writerInstallLatenciesMs = [];
	const writerLullLatenciesMs = [];
	const writerReopenLatenciesMs = [];
	const eventLoopP99Ms = [];
	const epochRecords = [];
	const samples = [];

	let completedTransitions = 0;
	let totalMovesAdmitted = 0;
	let totalOfflineCohortReturns = 0;
	let totalDisplacedRecovered = 0;
	let creatorRestarts = 0;
	let creatorLullsMaintained = 0;
	let digestMismatches = 0;
	let finalCreatorDisk = Object.freeze({ bytes: 0, files: 0 });
	let finalProofStats = Object.freeze({
		issuanceBookObservations: 0,
		peakMaintenanceProofBytes: 0,
		peakMaintenanceProofEpoch: -1,
		peakOrdinaryProofBytes: 0,
		peakOrdinaryProofEpoch: -1,
		proofExhaustions: 0,
		retirementSelections: 0,
		speculativeLullAborts: 0,
		speculativeLullCommits: 0,
	});
	let latestCreatorCpu = { system: 0, user: 0 };
	let latestCarrierTelemetry = null;
	const latestShardCpus = Array.from({ length: writerShards }, () => ({ system: 0, user: 0 }));

	try {
		// Spawn 1 dedicated Creator OS process + K Writer-shard OS processes.
		spawnRoleChild("creator-proc", []);
		for (let shardIndex = 0; shardIndex < writerShards; shardIndex += 1) {
			spawnRoleChild("writer-shard", [
				"--shard-index",
				String(shardIndex),
				"--writer-indices",
				shardPartitions[shardIndex].join(","),
			]);
		}

		await Promise.race([
			hub.allConnected,
			new Promise((_, rejectPromise) =>
				setTimeout(() => rejectPromise(new Error("R10_SHARDED_CHILDREN_CONNECT_TIMEOUT")), 60_000)
			),
		]);

		// Initialize Creator first so its ingress handler is active, then open all 7 writer shards in parallel.
		const { creatorInvite } = await hub.callCreator("init", {});
		await Promise.all(shardPartitions.map((_, shardIndex) => hub.callShard(shardIndex, "init", { creatorInvite })));

		let pendingDisplacedKeys = [];

		for (let epoch = 0; epoch <= targetEpochs; epoch += 1) {
			const epochStarted = performance.now();

			// 1. All 64 active writers issue, sign, persist, and publish moves over real loopback TCP sockets.
			const issueStarted = performance.now();
			await hub.callCreator("issueCreatorMove", { epoch });
			const shardIssueResults = await Promise.all(
				shardPartitions.map((_, shardIndex) => hub.callShard(shardIndex, "issueEpochMoves", { epoch }))
			);
			const issueWaveMs = performance.now() - issueStarted;
			issueWaveLatenciesMs.push(issueWaveMs);
			totalMovesAdmitted += 1 + shardIssueResults.reduce((acc, item) => acc + item.issued, 0);

			const verified = await hub.callCreator("verifyCreatorEpoch", { epoch, pendingDisplacedKeys });
			totalDisplacedRecovered += verified.recoveredThisEpoch;
			latestCarrierTelemetry = verified.carrierTelemetry ?? latestCarrierTelemetry;
			pendingDisplacedKeys = [];
			epochRecords.push(Object.freeze(verified.epochRecord));

			let sealMs = 0;
			let adoptMs = 0;
			let exportMs = 0;
			let lullMs = 0;
			let installWaveMs = 0;
			let epochInstSum = 0;
			let epochInstCount = 0;
			let epochLullSum = 0;
			let epochReopSum = 0;
			let epochReopCount = 0;

			if (epoch < targetEpochs) {
				// 2. Deterministic rotating offline cohort (8 writers, 2 displaced) across shards in parallel.
				const cohortIndices = Array.from(
					{ length: r10OfflineCohortSize },
					(_, offset) => 1 + ((epoch * r10OfflineCohortSize + offset) % (r10Writers - 1))
				);
				const cohortSet = new Set(cohortIndices);

				const cohortSpecsByShard = Array.from({ length: writerShards }, () => []);
				const displacedEntries = [];
				for (let offset = 0; offset < cohortIndices.length; offset += 1) {
					const writerIndex = required(cohortIndices[offset]);
					const shardIndex = required(writerToShard.get(writerIndex));
					let displacedBlock = null;
					let pending = false;
					if (offset < r10DisplacedPerEpoch) {
						displacedBlock = {
							id: `writer-${String(writerIndex).padStart(2, "0")}`,
							kind: "stone",
							x: -(epoch + 1),
							y: -(writerIndex + 1),
						};
						pending = offset === 1;
						pendingDisplacedKeys.push(`${displacedBlock.id}@${displacedBlock.x}:${displacedBlock.y}`);
						displacedEntries.push([writerIndex, displacedBlock]);
					}
					cohortSpecsByShard[shardIndex].push({ displacedBlock, pending, writerIndex });
				}

				await Promise.all(
					cohortSpecsByShard.map((cohortSpecs, shardIndex) =>
						cohortSpecs.length === 0
							? Promise.resolve()
							: hub.callShard(shardIndex, "prepareOfflineCohort", { cohortSpecs, epoch })
					)
				);

				// 3. Dedicated Creator OS process: seal -> adopt -> lull -> optional cold restart -> export offer.
				const transition = await hub.callCreator("transitionEpoch", {
					epoch,
					restart: epoch % restartEvery === 1,
					worldDigest: verified.worldDigest,
				});
				sealMs = transition.sealMs;
				adoptMs = transition.adoptMs;
				lullMs = transition.lullMs;
				exportMs = transition.exportMs;
				if (transition.lullMaintained) creatorLullsMaintained += 1;
				if (transition.restarted) creatorRestarts += 1;

				// 4-5. All 7 writer shards run their 9 writers (online installs + offline cohort cold reopens,
				// displaced rebases, recovery-pool lulls, and exact digest verification) in one balanced
				// parallel wave across all 7 OS processes with zero inter-wave idle barrier.
				const installWaveStarted = performance.now();
				const syncBaseParams = {
					adoptedAuthority: transition.adoptedAuthority,
					currencyStatement: transition.currencyStatement,
					decodedWorld: verified.decodedWorld,
					displacedEntries,
					epoch,
					installConcurrency,
					offer: transition.offer,
					worldDigest: verified.worldDigest,
				};

				const shardSyncResults = await Promise.all(
					shardPartitions.map((indices, shardIndex) => {
						const onlineWriterIndices = indices.filter((index) => !cohortSet.has(index));
						const offlineWriterIndices = indices.filter((index) => cohortSet.has(index));
						return hub.callShard(shardIndex, "syncShardWriters", {
							...syncBaseParams,
							offlineWriterIndices,
							onlineWriterIndices,
						});
					})
				);
				installWaveMs = performance.now() - installWaveStarted;

				for (const result of shardSyncResults) {
					digestMismatches += result.digestMismatches;
					totalOfflineCohortReturns += result.offlineReturns;
					for (const value of result.installLatenciesMs) {
						writerInstallLatenciesMs.push(value);
						epochInstSum += value;
						epochInstCount += 1;
					}
					for (const value of result.lullLatenciesMs) {
						writerLullLatenciesMs.push(value);
						epochLullSum += value;
					}
					for (const value of result.reopenLatenciesMs) {
						writerReopenLatenciesMs.push(value);
						epochReopSum += value;
						epochReopCount += 1;
					}
				}

				completedTransitions += 1;
				sealLatenciesMs.push(sealMs);
				adoptLatenciesMs.push(adoptMs);
				exportLatenciesMs.push(exportMs);
				lullLatenciesMs.push(lullMs);
				installWaveLatenciesMs.push(installWaveMs);
			}

			// 6. Parallel post-GC memory samples (--expose-gc) from isolated Creator + all 7 Writer shards.
			const [creatorSample, ...shardSamples] = await Promise.all([
				hub.callCreator("samplePostGc", {}),
				...shardPartitions.map((_, shardIndex) => hub.callShard(shardIndex, "samplePostGc", {})),
			]);
			eventLoopP99Ms.push(creatorSample.elP99Ms);
			finalCreatorDisk = creatorSample.creatorDisk;
			finalProofStats = creatorSample.proofStats;
			latestCreatorCpu = creatorSample.cpuUsage;
			for (const shardSample of shardSamples) {
				latestShardCpus[shardSample.shardIndex] = shardSample.cpuUsage;
			}

			const aggregateMemory = sumMemories([creatorSample.memory, ...shardSamples.map((entry) => entry.memory)]);
			samples.push(
				Object.freeze({
					aggregateMemory,
					epoch,
					gcTurns: 3,
					memory: creatorSample.memory,
					postGc: true,
					shardMemories: Object.freeze(
						shardSamples.map((entry) =>
							Object.freeze({
								memory: entry.memory,
								shardIndex: entry.shardIndex,
								writerCount: entry.writerCount,
							})
						)
					),
				})
			);

			if (verbose || epoch % 10 === 0 || epoch === targetEpochs) {
				const wire = hub.wireStats();
				process.stderr.write(
					`[r10-${1 + writerShards}proc:${r10Writers}w] epoch=${epoch}/${targetEpochs} ` +
						`issue${r10Writers}=${issueWaveMs.toFixed(0)}ms seal=${sealMs.toFixed(1)}ms adopt=${adoptMs.toFixed(1)}ms lull=${lullMs.toFixed(1)}ms ` +
						`install${r10Writers - 1}=${installWaveMs.toFixed(0)}ms (inst=${epochInstCount > 0 ? (epochInstSum / epochInstCount).toFixed(0) : "0"}ms lull=${epochInstCount > 0 ? (epochLullSum / epochInstCount).toFixed(0) : "0"}ms reop=${epochReopCount > 0 ? (epochReopSum / epochReopCount).toFixed(0) : "0"}ms) ` +
						`elP99=${creatorSample.elP99Ms.toFixed(1)}ms ` +
						`creatorOwned=${(creatorSample.memory.ownedBytes / BYTES_PER_MIB).toFixed(1)}MiB ` +
						`creatorHeap=${(creatorSample.memory.heapUsed / BYTES_PER_MIB).toFixed(1)}MiB ` +
						`agg${1 + writerShards}Owned=${(aggregateMemory.ownedBytes / BYTES_PER_MIB).toFixed(1)}MiB ` +
						`maintProofPeak=${(finalProofStats.peakMaintenanceProofBytes / BYTES_PER_MIB).toFixed(2)}MiB ` +
						`ordProofPeak=${(finalProofStats.peakOrdinaryProofBytes / 1024).toFixed(0)}KiB ` +
						`wire=${(wire.wirePubBytes / 1024).toFixed(0)}KiB+${(wire.snapBytes / BYTES_PER_MIB).toFixed(1)}MiB ` +
						`epochWall=${(performance.now() - epochStarted).toFixed(0)}ms\n`
				);
			}
		}

		// Final cold reopen of Creator to verify exact durable recovery at terminal epoch.
		const finalReopen = await hub.callCreator("finalColdReopen", {});
		finalCreatorDisk = finalReopen.creatorDisk;
		finalProofStats = finalReopen.proofStats;
		creatorRestarts += 1;

		// Graceful shutdown of all 8 OS child processes before reporting final metrics.
		shuttingDown = true;
		const [creatorShutdown, ...shardShutdowns] = await Promise.allSettled([
			hub.callCreator("shutdown", {}, 30_000),
			...shardPartitions.map((_, shardIndex) => hub.callShard(shardIndex, "shutdown", {}, 30_000)),
		]);
		if (creatorShutdown.status === "fulfilled") {
			latestCreatorCpu = creatorShutdown.value.cpuUsage;
			finalProofStats = creatorShutdown.value.proofStats;
		}
		for (const result of shardShutdowns) {
			if (result.status === "fulfilled") {
				latestShardCpus[result.value.shardIndex] = result.value.cpuUsage;
			}
		}

		let cleanExitCount = 0;
		const childPids = [];
		for (const entry of children) {
			childPids.push(entry.pid);
			const exited = await waitChildExit(entry.child, 15_000);
			if (exited !== null && exited.code === 0 && exited.signal === null) {
				cleanExitCount += 1;
			} else if (entry.child.exitCode === null && entry.child.signalCode === null) {
				entry.child.kill("SIGTERM");
				const afterTerm = await waitChildExit(entry.child, 3_000);
				if (afterTerm === null) {
					entry.child.kill("SIGKILL");
					await waitChildExit(entry.child, 2_000);
				}
			}
		}

		let orphanCount = 0;
		for (const pid of childPids) {
			if (typeof pid !== "number") continue;
			try {
				process.kill(pid, 0);
				orphanCount += 1;
			} catch {
				// Expected ESRCH once child process has exited cleanly.
			}
		}

		const elapsedMs = Math.round(performance.now() - startedAt);
		const coordinatorCpu = process.cpuUsage(coordinatorCpuStart);
		const coordinatorCpuSeconds = (coordinatorCpu.user + coordinatorCpu.system) / 1e6;
		const childCpuMicros =
			latestCreatorCpu.user +
			latestCreatorCpu.system +
			latestShardCpus.reduce((acc, entry) => acc + entry.user + entry.system, 0);
		const childCpuSeconds = childCpuMicros / 1e6;
		const totalCpuSeconds = coordinatorCpuSeconds + childCpuSeconds;
		const effectiveCoresUtilized = elapsedMs > 0 ? totalCpuSeconds / (elapsedMs / 1000) : 0;

		const aggregateOwnedPeakBytes = Math.max(...samples.map(({ aggregateMemory }) => aggregateMemory.ownedBytes));
		const aggregateHeapPeakBytes = Math.max(...samples.map(({ aggregateMemory }) => aggregateMemory.heapUsed));
		const aggregateRssPeakBytes = Math.max(...samples.map(({ aggregateMemory }) => aggregateMemory.rss));
		const steadyStart = Math.max(4, Math.floor(samples.length / 2));
		const steadyWindow = samples.slice(steadyStart);
		const aggregateOwnedSlope = r10OlsSlope(steadyWindow, ({ aggregateMemory }) => aggregateMemory.ownedBytes);
		const aggregateHeapSlope = r10OlsSlope(steadyWindow, ({ aggregateMemory }) => aggregateMemory.heapUsed);
		const perShardMemory = Array.from({ length: writerShards }, (_, shardIndex) => {
			const shardSeries = samples.map((sample) => ({
				epoch: sample.epoch,
				memory: required(sample.shardMemories.find((entry) => entry.shardIndex === shardIndex)).memory,
			}));
			const shardSteady = shardSeries.slice(steadyStart);
			return Object.freeze({
				maxHeapUsed: Math.max(...shardSeries.map(({ memory }) => memory.heapUsed)),
				maxOwnedBytes: Math.max(...shardSeries.map(({ memory }) => memory.ownedBytes)),
				maxRss: Math.max(...shardSeries.map(({ memory }) => memory.rss)),
				ownedSlope: r10OlsSlope(shardSteady, ({ memory }) => memory.ownedBytes),
				shardIndex,
				writerCount: shardPartitions[shardIndex].length,
			});
		});

		const semanticDigest = r10SemanticDigest(epochRecords);
		const rawReport = Object.freeze({
			completedTransitions,
			creatorDiskBytes: finalCreatorDisk.bytes,
			creatorDiskFiles: finalCreatorDisk.files,
			creatorLullsMaintained,
			creatorRestarts,
			digestMismatches,
			displacedPerEpoch: r10DisplacedPerEpoch,
			elapsedMs,
			epochRecords,
			issuanceBookObservations: finalProofStats.issuanceBookObservations,
			latenciesMs: Object.freeze({
				adoptMax: maxOf(adoptLatenciesMs),
				adoptP50: percentile(adoptLatenciesMs, 0.5),
				adoptP95: percentile(adoptLatenciesMs, 0.95),
				adoptP99: percentile(adoptLatenciesMs, 0.99),
				eventLoopP99Max: maxOf(eventLoopP99Ms),
				eventLoopP99Median: percentile(eventLoopP99Ms, 0.5),
				exportP50: percentile(exportLatenciesMs, 0.5),
				exportP95: percentile(exportLatenciesMs, 0.95),
				installWaveMax: maxOf(installWaveLatenciesMs),
				installWaveP50: percentile(installWaveLatenciesMs, 0.5),
				installWaveP95: percentile(installWaveLatenciesMs, 0.95),
				issueWaveMax: maxOf(issueWaveLatenciesMs),
				issueWaveP50: percentile(issueWaveLatenciesMs, 0.5),
				issueWaveP95: percentile(issueWaveLatenciesMs, 0.95),
				lullMax: maxOf(lullLatenciesMs),
				lullP50: percentile(lullLatenciesMs, 0.5),
				lullP95: percentile(lullLatenciesMs, 0.95),
				lullP99: percentile(lullLatenciesMs, 0.99),
				sealMax: maxOf(sealLatenciesMs),
				sealP50: percentile(sealLatenciesMs, 0.5),
				sealP95: percentile(sealLatenciesMs, 0.95),
				sealP99: percentile(sealLatenciesMs, 0.99),
				writerInstallMax: maxOf(writerInstallLatenciesMs),
				writerInstallP50: percentile(writerInstallLatenciesMs, 0.5),
				writerInstallP95: percentile(writerInstallLatenciesMs, 0.95),
				writerLullMax: maxOf(writerLullLatenciesMs),
				writerLullP50: percentile(writerLullLatenciesMs, 0.5),
				writerLullP95: percentile(writerLullLatenciesMs, 0.95),
				writerReopenMax: maxOf(writerReopenLatenciesMs),
				writerReopenP50: percentile(writerReopenLatenciesMs, 0.5),
				writerReopenP95: percentile(writerReopenLatenciesMs, 0.95),
			}),
			mode: "sharded",
			peakMaintenanceProofBytes: finalProofStats.peakMaintenanceProofBytes,
			peakMaintenanceProofEpoch: finalProofStats.peakMaintenanceProofEpoch,
			peakOrdinaryProofBytes: finalProofStats.peakOrdinaryProofBytes,
			peakOrdinaryProofEpoch: finalProofStats.peakOrdinaryProofEpoch,
			proofExhaustions: finalProofStats.proofExhaustions,
			rawLatencySeries: Object.freeze({
				adoptLatenciesMs: Object.freeze([...adoptLatenciesMs]),
				eventLoopP99Ms: Object.freeze([...eventLoopP99Ms]),
				exportLatenciesMs: Object.freeze([...exportLatenciesMs]),
				installWaveLatenciesMs: Object.freeze([...installWaveLatenciesMs]),
				issueWaveLatenciesMs: Object.freeze([...issueWaveLatenciesMs]),
				lullLatenciesMs: Object.freeze([...lullLatenciesMs]),
				sealLatenciesMs: Object.freeze([...sealLatenciesMs]),
				writerInstallLatenciesMs: Object.freeze([...writerInstallLatenciesMs]),
				writerLullLatenciesMs: Object.freeze([...writerLullLatenciesMs]),
				writerReopenLatenciesMs: Object.freeze([...writerReopenLatenciesMs]),
			}),
			retirementSelections: finalProofStats.retirementSelections,
			samples,
			semanticDigest,
			sharded: Object.freeze({
				aggregateHeapPeakBytes,
				aggregateHeapSlope,
				aggregateOwnedPeakBytes,
				aggregateOwnedSlope,
				aggregateRssPeakBytes,
				childProcessSummary: Object.freeze({
					cleanExitCount,
					orphanCount,
					pids: Object.freeze(childPids),
					spawnedCount: children.length,
				}),
				cpu: Object.freeze({
					childCpuSeconds,
					coordinatorCpuSeconds,
					effectiveCoresUtilized,
					totalCpuSeconds,
				}),
				perShardMemory: Object.freeze(perShardMemory),
				processCount: 1 + writerShards,
				relayEndpoint: `${hub.host}:${hub.port}`,
				remoteHosts: Object.freeze([...remoteHosts]),
				shardWriterCounts: Object.freeze(shardPartitions.map((entry) => entry.length)),
				storageLayout,
				wireStats: hub.wireStats(),
				writerShards,
			}),
			speculativeLullAborts: finalProofStats.speculativeLullAborts,
			speculativeLullCommits: finalProofStats.speculativeLullCommits,
			storageLayout,
			targetEpochs,
			totalDisplacedRecovered,
			totalMovesAdmitted,
			totalOfflineCohortReturns,
			offlineCohortSize: r10OfflineCohortSize,
			wave3CarrierTelemetry: latestCarrierTelemetry === null ? null : Object.freeze({ ...latestCarrierTelemetry }),
			writers: r10Writers,
		});

		const evaluation = evaluateR10Report(rawReport);
		if (orphanCount !== 0) {
			throw new Error(`R10_SHARDED_ORPHAN_PROCESSES_DETECTED:${orphanCount}`);
		}
		if (cleanExitCount !== children.length) {
			throw new Error(`R10_SHARDED_UNCLEAN_CHILD_EXITS:${cleanExitCount}/${children.length}`);
		}
		const summary = Object.freeze({ ...rawReport, evaluation });
		if (outPath !== undefined) {
			const { writeFileSync } = await import("node:fs");
			mkdirSync(resolve(outPath, ".."), { recursive: true });
			writeFileSync(outPath, `${JSON.stringify(summary, null, 2)}\n`);
		}
		return summary;
	} finally {
		shuttingDown = true;
		abortSignal?.removeEventListener("abort", onExternalAbort);
		if (registerOwnSignalHandlers) {
			process.off("SIGINT", onParentSignal);
			process.off("SIGTERM", onParentSignal);
		}
		for (const entry of children) {
			if (entry.child.exitCode === null && entry.child.signalCode === null) {
				entry.child.kill("SIGTERM");
				const exited = await waitChildExit(entry.child, 2_000);
				if (exited === null) {
					entry.child.kill("SIGKILL");
					await waitChildExit(entry.child, 2_000);
				}
			}
		}
		await hub.close();
		rmSync(runDirectory, { force: true, recursive: true });
	}
}

const isMain = process.argv[1] !== undefined && import.meta.url === pathToFileURL(resolve(process.argv[1])).href;
if (isMain) {
	const role = process.argv[2];
	const runner =
		role === "creator-proc"
			? runCreatorProcess
			: role === "writer-shard"
				? runWriterShardProcess
				: () => Promise.reject(new TypeError(`R10_SHARDED_UNKNOWN_ROLE:${String(role)}`));
	runner().catch((error) => {
		console.error(error);
		process.exitCode = 1;
	});
}
