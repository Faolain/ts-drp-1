/* eslint-disable @typescript-eslint/explicit-function-return-type, jsdoc/require-jsdoc -- Plain JavaScript child process of track-s-cross-shard-chaos.mjs. */
import { decodeCanonical, encodeCanonical } from "@ts-drp/canonical";
import {
	buildMerkleTree,
	CompactMerkleAccumulator,
	deriveClosedEpochArchiveAppend,
	EMPTY_MERKLE_ROOT,
} from "@ts-drp/compaction";
import { stageLatchedAclOperations } from "@ts-drp/protocol-v3/latched-acl";
import {
	advanceChannelGuildCert,
	applyChannelOperation,
	authoritySetDigest,
	buildEpochOpMerkleTree,
	bytesToHex,
	canonicalDomainHashHex,
	computeTransferCutDigest,
	createDelegatedChannelState,
	createDestinationSagaShard,
	createSourceSagaShard,
	deserializeDestinationSagaShard,
	deserializeSourceSagaShard,
	destinationAdvanceEpoch,
	destinationRecordNonRedemptionAndAttest,
	destinationRedeemTransferCert,
	encodeCanonicalGuildAclSnapshot,
	hexToBytes,
	hydrateDelegatedChannelState,
	mergeObservedAuthorityHandoffs,
	mintAuthorityHandoffLink,
	PlayerInventoryObject,
	sagaTransferKey,
	serializeDestinationSagaShard,
	serializeSourceSagaShard,
	sourceAbortReservation,
	sourceFinalizeReservation,
	sourceReservations,
	sourceReserveAsset,
	sourceSealEpoch,
	unreconciledReserveEpochs,
	verifyDomainPayload,
	ZoneCrossingController,
	ZoneWorldShard,
} from "@ts-drp/sharding";
import assert from "node:assert/strict";
import { once } from "node:events";
import { existsSync } from "node:fs";
import { connect, createServer } from "node:net";
import { resolve } from "node:path";
import { createInterface } from "node:readline";
import { DatabaseSync } from "node:sqlite";
import { pathToFileURL } from "node:url";

import {
	archiveEpochAndUpgradeTransferCert,
	mintGuildCertFromRoomClose,
} from "../../packages/sharding/dist/src/live-room-bridge.js";
import {
	createSqliteOpenReserveTracker,
	createSqliteRollbackMaintenance,
	withSqliteOpenReserveEpochs,
} from "../../packages/storage-node/dist/src/internal/archive-release.js";

// One Track S shard in its own OS process: a guild, a delegated channel, a zone, or a player inventory. It owns one
// SQLite database (WAL, synchronous=FULL) and serves canonical frames over loopback TCP, one request per connection.
//
// Durability rule: a request is answered only after the transaction that holds its effect has committed. There are no
// fault hooks in here. Every fault (SIGKILL, partition, duplicate, reordering, lost reply) comes from the parent.

/** Signed by a player, so that a channel learns the author from a signature and never from the request. */
export const CHANNEL_OPERATION_DOMAIN = "ts-drp/track-s-chaos/channel-operation/v1";
/** Signed by a guild admin. */
export const GUILD_OPERATION_DOMAIN = "ts-drp/track-s-chaos/guild-operation/v1";

const WIRE_LIMITS = Object.freeze({ maxBytes: 32 * 1024 * 1024, maxDepth: 64, maxItems: 1_000_000 });
const REQUEST_TIMEOUT_MS = 20_000;
const EMPTY_ROOT = bytesToHex(EMPTY_MERKLE_ROOT);

// --- Wire -----------------------------------------------------------------------------------------------------

export function encodeFrame(value) {
	const body = encodeCanonical(value, WIRE_LIMITS);
	const frame = Buffer.alloc(4 + body.byteLength);
	frame.writeUInt32BE(body.byteLength, 0);
	frame.set(body, 4);
	return frame;
}

export function decodeFrame(frame) {
	return decodeCanonical(new Uint8Array(frame.subarray(4)), WIRE_LIMITS);
}

/** Resolves with one complete frame, or rejects when the peer goes away first. */
export function readFrame(socket) {
	return new Promise((resolveFrame, reject) => {
		const chunks = [];
		let received = 0;
		const lost = (cause) => reject(new Error("connection-lost", { cause }));
		socket.on("data", (chunk) => {
			chunks.push(chunk);
			received += chunk.byteLength;
			if (received < 4) return;
			const buffer = Buffer.concat(chunks);
			const expected = 4 + buffer.readUInt32BE(0);
			if (expected > WIRE_LIMITS.maxBytes) lost(new Error("frame too large"));
			else if (received >= expected) resolveFrame(buffer.subarray(0, expected));
		});
		socket.once("error", lost);
		socket.once("close", () => lost());
	});
}

/** Sends one raw frame over a new loopback TCP connection and returns the raw reply. */
export async function exchangeFrame(port, frame) {
	const socket = connect({ host: "127.0.0.1", port });
	socket.setTimeout(REQUEST_TIMEOUT_MS, () => socket.destroy(new Error("request timed out")));
	try {
		const reply = readFrame(socket);
		socket.write(frame);
		return await reply;
	} finally {
		socket.destroy();
	}
}

export async function request(port, method, params = {}) {
	const reply = decodeFrame(await exchangeFrame(port, encodeFrame({ method, params })));
	if (!reply.ok) throw new Error(reply.error);
	return reply.value;
}

// --- Durable state --------------------------------------------------------------------------------------------

function openDatabase(filename, reopen) {
	// A reopen that finds nothing must fail. Starting over would look like a recovery and lose every ledger.
	assert.equal(existsSync(filename), reopen, `unexpected database presence: ${filename}`);
	const db = new DatabaseSync(filename, { timeout: 5_000 });
	assert.equal(db.prepare("PRAGMA journal_mode=WAL").get().journal_mode, "wal");
	db.exec("PRAGMA synchronous=FULL");
	assert.equal(db.prepare("PRAGMA synchronous").get().synchronous, 2);
	db.exec("CREATE TABLE IF NOT EXISTS shard_state(key TEXT PRIMARY KEY, bytes BLOB NOT NULL) STRICT");
	return db;
}

export function readStateRow(db, key) {
	const bytes = db.prepare("SELECT bytes FROM shard_state WHERE key=?").get(key)?.bytes;
	assert(bytes instanceof Uint8Array, `missing durable state: ${key}`);
	return new Uint8Array(bytes);
}

function transact(db, operation) {
	db.exec("BEGIN IMMEDIATE");
	try {
		operation();
		db.exec("COMMIT");
	} catch (error) {
		db.exec("ROLLBACK");
		throw error;
	}
}

/** A lawful refusal. It is a normal answer, and it leaves no trace in the shard. */
class Refused extends Error {
	constructor(reason) {
		super(reason);
		this.value = { status: "rejected", reason };
	}
}

/**
 * Runs operations one at a time. `mutate` commits the new state together with the effects the operation queued, and
 * goes back to the last committed state if anything fails.
 */
function createStateOwner({ db, reopen, create, encode, decode, check = () => undefined }) {
	const upsert = db.prepare("INSERT INTO shard_state VALUES(?,?) ON CONFLICT(key) DO UPDATE SET bytes=excluded.bytes");
	const load = () => decode((key) => readStateRow(db, key));
	const commit = (state, effects) =>
		transact(db, () => {
			for (const [key, bytes] of Object.entries(encode(state))) upsert.run(key, bytes);
			for (const effect of effects) effect();
			check(state);
		});
	if (!reopen) commit(create(), []);
	let state = load();
	let tail = Promise.resolve();
	const exclusive = (operation) => {
		const run = tail.then(operation);
		tail = run.then(
			() => undefined,
			() => undefined
		);
		return run;
	};
	return {
		read: (operation) => exclusive(() => operation(state)),
		mutate: (operation) =>
			exclusive(async () => {
				const effects = [];
				try {
					const result = await operation(state, (effect) => effects.push(effect));
					commit(state, effects);
					return result;
				} catch (error) {
					state = load();
					if (error instanceof Refused) return error.value;
					throw error;
				}
			}),
	};
}

function activeAuthority(chain) {
	return chain.handoffs.at(-1)?.nextAuthority ?? chain.pin.genesisAuthority;
}

/** A quorum of the authority in force. The signer left out changes with the epoch, so any two of three must do. */
function quorumSigners(chain, keys, epoch) {
	const { signers, quorum } = activeAuthority(chain);
	const available = keys.filter((key) => signers.some((signer) => signer.id === key.signerId));
	const start = epoch % available.length;
	return [...available.slice(start), ...available.slice(0, start)].slice(0, quorum);
}

// --- Guild ----------------------------------------------------------------------------------------------------

function guildShard({ db, reopen, config, peer }) {
	const { objectId } = config.pin;
	const owner = createStateOwner({
		db,
		reopen,
		create: () => ({
			acl: config.initialAcl,
			staged: [],
			chain: { pin: config.pin, handoffs: [] },
			cert: null,
		}),
		encode: (state) => ({ guild: encodeCanonical(state) }),
		decode: (row) => decodeCanonical(row("guild")),
	});
	return {
		"guild.stage": ({ operation, signature }) =>
			owner.mutate((state) => {
				const actorKey = hexToBytes(operation.actor);
				assert(verifyDomainPayload(GUILD_OPERATION_DOMAIN, operation, signature, actorKey), "invalid admin signature");
				const operations = [...state.staged, operation];
				const staged = stageLatchedAclOperations({ operations, snapshot: state.acl });
				assert(staged.ok, `guild operation refused: ${staged.reason}`);
				state.staged = operations;
				return { effectiveEpoch: staged.next.epoch };
			}),
		"guild.rotate": () =>
			owner.mutate((state) => {
				const { acl, chain } = state;
				const handoff = mintAuthorityHandoffLink({
					objectId,
					fromAuthorityEpoch: chain.handoffs.at(-1)?.effectiveEpoch ?? chain.pin.genesisEpoch,
					effectiveEpoch: acl.epoch,
					previousAuthority: activeAuthority(chain),
					nextAuthority: config.nextAuthority,
					signers: quorumSigners(chain, config.keys, acl.epoch),
				});
				state.chain = { pin: chain.pin, handoffs: [...chain.handoffs, handoff] };
				return { effectiveEpoch: handoff.effectiveEpoch };
			}),
		"guild.seal": () =>
			owner.mutate(async (state) => {
				const { acl, chain, staged } = state;
				const { aclDigest, exactCanonicalAclBytes } = encodeCanonicalGuildAclSnapshot(acl);
				const ops = await buildEpochOpMerkleTree(staged.map((operation) => encodeCanonical(operation)));
				state.cert = mintGuildCertFromRoomClose({
					objectId,
					epoch: acl.epoch,
					cutDigest: computeTransferCutDigest(objectId, acl.epoch, ops.rootHex, aclDigest, staged.length),
					aclDigest,
					archiveIndexRoot: EMPTY_ROOT,
					archiveIndexSize: 0,
					exactCanonicalLatchedAclBytes: exactCanonicalAclBytes,
					authorityChain: chain,
					signers: quorumSigners(chain, config.keys, acl.epoch),
				});
				const next = stageLatchedAclOperations({ operations: staged, snapshot: acl });
				assert(next.ok, `guild close refused: ${next.reason}`);
				state.acl = next.next;
				state.staged = [];
				return { sealedEpoch: acl.epoch, cert: state.cert };
			}),
		"guild.publish": async ({ to }) =>
			peer(to, "channel.updateGuildCert", { cert: await owner.read((state) => state.cert) }),
	};
}

// --- Delegated channel ----------------------------------------------------------------------------------------

function channelShard({ db, reopen, config }) {
	const { channelObjectId, guildTrustPin } = config;
	const owner = createStateOwner({
		db,
		reopen,
		create: () => ({ channel: createDelegatedChannelState({ channelObjectId, guildTrustPin }) }),
		encode: ({ channel }) => ({ channel: encodeCanonical(channel, WIRE_LIMITS) }),
		decode: (row) => {
			// Verifies the restored guild certificate against the pinned guild again.
			const hydrated = hydrateDelegatedChannelState(decodeCanonical(row("channel"), WIRE_LIMITS));
			assert(hydrated.ok, `channel state refused: ${hydrated.reason}`);
			return { channel: hydrated.state };
		},
	});
	const advance = (state, result) => {
		if (!result.ok) throw new Refused(result.reason);
		state.channel = result.state;
		return { status: "accepted", guildEpoch: result.state.latestGuildEpoch };
	};
	return {
		"channel.updateGuildCert": ({ cert }) =>
			owner.mutate((state) => advance(state, advanceChannelGuildCert(state.channel, cert))),
		"channel.submit": ({ author, operation, signature }) =>
			owner.mutate((state) => {
				const payload = { channelObjectId, author, operation };
				if (!verifyDomainPayload(CHANNEL_OPERATION_DOMAIN, payload, signature, hexToBytes(author))) {
					throw new Refused("author-not-authenticated");
				}
				return advance(state, applyChannelOperation(state.channel, author, operation));
			}),
		"channel.inspect": () =>
			owner.read(({ channel }) => ({
				guildEpoch: channel.latestGuildEpoch,
				observedHandoffs: channel.guildHandoffs.length,
				messages: channel.messages,
			})),
	};
}

// --- Zone -----------------------------------------------------------------------------------------------------

function zoneShard({ db, reopen, config, peer }) {
	const controller = new ZoneCrossingController(config.zoneSigner);
	db.exec("CREATE TABLE IF NOT EXISTS zone_arrivals(receipt_digest TEXT PRIMARY KEY) STRICT");
	const arrived = db.prepare("SELECT 1 FROM zone_arrivals WHERE receipt_digest=?");
	const recordArrival = db.prepare("INSERT INTO zone_arrivals VALUES(?)");
	const owner = createStateOwner({
		db,
		reopen,
		create: () => ({ zone: new ZoneWorldShard(config.zoneObjectId) }),
		encode: ({ zone }) => ({ zone: zone.serialize() }),
		decode: (row) => ({ zone: ZoneWorldShard.restore(row("zone")) }),
	});
	return {
		"zone.join": ({ playerId, position }) => owner.mutate(({ zone }) => zone.joinZone(playerId, position)),
		"zone.snapshot": () => owner.read(({ zone }) => ({ bytes: zone.serialize() })),
		// The destination commits the arrival first. A crash in between shows the player in both zones until the retry,
		// which is harmless because a zone holds a position and a pointer, never an asset.
		"zone.cross": ({ playerId, to, target }) =>
			owner.mutate(async ({ zone }) => {
				const destination = ZoneWorldShard.restore((await peer(to, "zone.snapshot", {})).bytes);
				const receipt = controller.prepare(playerId, zone, destination, target);
				const arrival = await peer(to, "zone.arrive", { receipt, from: zone.serialize() });
				controller.handoffPlayerToZone(receipt, zone, destination);
				return arrival;
			}),
		"zone.arrive": ({ receipt, from }) =>
			owner.mutate(({ zone }, effect) => {
				const digest = canonicalDomainHashHex("ts-drp/track-s-chaos/zone-receipt/v1", receipt);
				if (arrived.get(digest) !== undefined) return { status: "duplicate" };
				controller.handoffPlayerToZone(receipt, ZoneWorldShard.restore(from), zone);
				effect(() => recordArrival.run(digest));
				return { status: "accepted" };
			}),
	};
}

// --- Player inventory -----------------------------------------------------------------------------------------

const ARCHIVE_LIMITS = Object.freeze({
	maxSegmentBytes: 16 * 1024 * 1024,
	chunkBytes: 65_536,
	maxChunks: 256,
	maxRecordsPerSegment: 65_536,
	maxSegments: 65_536,
});
const ARCHIVE_CAPACITY = Object.freeze({
	maxArtifactBytes: 1024 * 1024,
	maxTotalEncodedBytes: 32 * 1024 * 1024,
	maxArtifacts: 1024,
	maxAppendArtifacts: 256,
	maxAppendEncodedBytes: 8 * 1024 * 1024,
	maxControlBytes: 1024 * 1024,
	maxReadPageEntries: 16,
	maxReadPageBytes: 1024 * 1024,
	maxReadHandles: 4,
	maxQueuedCalls: 64,
});

/** The anchor `PlayerInventoryObject.archiveEpoch` derives for the same cut, so both archives must be identical. */
function inventoryEpochAnchor(checkpoint, cut) {
	const { objectId, epoch, aclDigest, cutDigest, authorityDigest } = cut.seal;
	assert.equal(checkpoint.archiveEntries.length, 0, "this harness archives one epoch per inventory");
	return encodeCanonical({
		kind: "drp-epoch-anchor",
		protocolMajor: 3,
		objectId,
		epoch,
		aclDigest,
		archiveIndexRoot: EMPTY_ROOT,
		blueprintDigest: canonicalDomainHashHex("ts-drp/inventory-blueprint/v1", { namespace: "player-inventory" }),
		cryptoSuiteId: "ed25519-sha256-v3",
		cutDigest,
		historyRoot: EMPTY_ROOT,
		historySize: 0,
		parametersDigest: canonicalDomainHashHex("ts-drp/inventory-archive-parameters/v1", ARCHIVE_LIMITS),
		previousAnchor: checkpoint.previousAnchor,
		profileDigest: canonicalDomainHashHex("ts-drp/inventory-profile/v1", { authorityDigest }),
		signerSetDigest: authorityDigest,
		stateDigest: cut.root,
	});
}

/** Appends a closed epoch to the production SQLite archive tier. Repeating a committed append changes nothing. */
async function storeArchive(store, archived, genesis) {
	const { position } = await store.inspect();
	if (position.root === archived.archiveIndexRoot) return position;
	const { closedArchive: archive, limits } = archived;
	const append = await deriveClosedEpochArchiveAppend({
		archive,
		expectedPreviousRoot: position.root,
		previousSnapshot: new CompactMerkleAccumulator().snapshot(),
		previousEndOrdinal: position.lastOrdinal,
		limits,
	});
	const { intentDigest } = await store.beginAppend({
		objectId: archive.objectId,
		pinnedGenesisAnchorDigest: genesis,
		sourceEpoch: archive.epoch,
		sourceAnchorDigest: archive.sourceAnchorDigest,
		sourceCloseSetRoot: archive.closeSetRoot,
		expected: position,
		targetRoot: append.binding.targetArchiveIndexRoot,
		artifacts: append.artifacts.map((artifact) => artifact.ref),
		indexEntries: append.indexEntries,
	});
	for (const artifact of append.artifacts) await store.writeArtifact({ intentDigest, ...artifact });
	await store.prepareAppend(intentDigest);
	return store.commitPreparedAppend({ intentDigest, expected: position });
}

/** Storage facts of one rollback generation, read from the inventory database on the given connection. */
function rollbackCensus(objectId, rollbackPolicyDigest) {
	return (db, generationId) => {
		const generation = db.prepare("SELECT epoch FROM rollback_generations WHERE generation_id=?").get(generationId);
		const manifest = db.prepare("SELECT * FROM archive_manifest WHERE id=1").get();
		assert(generation !== undefined && manifest !== undefined, "generation or archive is unknown");
		const generations = db.prepare("SELECT generation_id, epoch FROM rollback_generations ORDER BY epoch").all();
		return {
			availabilityPolicyDigest: rollbackPolicyDigest(0),
			headRevision: generations.length,
			policyRevision: 0,
			storageRevision: manifest.revision,
			generationRevision: generations.length,
			headEpoch: generations.length,
			epoch: generation.epoch,
			certified: true,
			usableRollbackIds: generations.map((row) => row.generation_id),
			manifest: {
				objectId,
				epoch: manifest.epoch,
				archiveRootDigest: manifest.root,
				archiveIndexSize: manifest.size,
				lastArchivedOrdinal: manifest.last_ordinal,
				revision: manifest.revision,
			},
			fromEpoch: manifest.from_epoch,
			minMirrorReceipts: 0,
			receiptTtlMs: 60_000,
			mirrors: new Map(),
		};
	};
}

const sorted = (values) => [...values].sort();

/**
 * Every operation runs on two independent implementations: `PlayerInventoryObject`, and the S3 saga ledgers with their
 * SQLite open-reserve register. They commit in one transaction, and a disagreement aborts it.
 *
 * A saga destination shard only records what arrived, so an arrival is also entered as spendable in the source shard.
 */
function inventoryShard({ db, reopen, config, peer, filename }) {
	const { playerId, pins, keys, genesisAuthority, assets } = config;
	const pin = pins[playerId];
	const { objectId } = pin;
	const playerByObjectId = new Map(Object.entries(pins).map(([player, { objectId: id }]) => [id, player]));
	const genesisDigest = canonicalDomainHashHex("ts-drp/inventory-genesis/v1", pin);
	db.exec(
		"CREATE TABLE IF NOT EXISTS saga_effects(seq INTEGER PRIMARY KEY, kind TEXT NOT NULL, asset_id TEXT NOT NULL, src_object_id TEXT NOT NULL, nonce TEXT NOT NULL) STRICT;" +
			"CREATE TABLE IF NOT EXISTS announced_reserves(src_object_id TEXT NOT NULL, nonce TEXT NOT NULL, bytes BLOB NOT NULL, PRIMARY KEY(src_object_id, nonce)) STRICT;" +
			"CREATE TABLE IF NOT EXISTS rollback_generations(generation_id TEXT PRIMARY KEY, epoch INTEGER NOT NULL UNIQUE) STRICT;" +
			"CREATE TABLE IF NOT EXISTS archive_manifest(id INTEGER PRIMARY KEY CHECK(id=1), root TEXT NOT NULL, size INTEGER NOT NULL, last_ordinal INTEGER NOT NULL, revision INTEGER NOT NULL, from_epoch INTEGER NOT NULL, epoch INTEGER NOT NULL) STRICT"
	);
	const tracker = createSqliteOpenReserveTracker(db);
	const insertEffect = db.prepare("INSERT INTO saga_effects(kind,asset_id,src_object_id,nonce) VALUES(?,?,?,?)");
	const insertGeneration = db.prepare("INSERT INTO rollback_generations VALUES(?,?)");
	const insertAnnounced = db.prepare("INSERT INTO announced_reserves VALUES(?,?,?) ON CONFLICT DO NOTHING");
	const selectAnnounced = db.prepare("SELECT bytes FROM announced_reserves WHERE src_object_id=? AND nonce=?");

	const owner = createStateOwner({
		db,
		reopen,
		create: () => ({
			inventory: new PlayerInventoryObject(
				playerId,
				genesisAuthority.signers[0].publicKey,
				assets.map((asset) => ({ ...asset, ownerId: playerId, originObjectId: objectId })),
				0,
				genesisAuthority
			),
			source: createSourceSagaShard({ objectId, assets: assets.map(({ assetId }) => [assetId, playerId]) }),
			destination: createDestinationSagaShard({ objectId }),
		}),
		encode: ({ inventory, source, destination }) => ({
			inventory: inventory.serialize(),
			source: serializeSourceSagaShard(source),
			destination: serializeDestinationSagaShard(destination),
		}),
		decode: (row) => ({
			inventory: PlayerInventoryObject.restore(row("inventory"), pin),
			source: deserializeSourceSagaShard(row("source")),
			destination: deserializeDestinationSagaShard(row("destination")),
		}),
		check: ({ inventory, source, destination }) => {
			const open = inventory.reservations.filter((record) => record.phase === "reserved");
			assert.deepEqual(
				sorted(inventory.activeAssets.map((asset) => asset.assetId)),
				sorted(source.activeAssets.keys()),
				"spendable assets diverged"
			);
			assert.deepEqual(
				sorted(open.map((record) => record.reservationDigest)),
				sorted(source.escrowedReservations.keys()),
				"escrows diverged"
			);
			assert.deepEqual([source.currentEpoch, destination.currentEpoch], [inventory.epoch, inventory.epoch]);
			assert.deepEqual(
				tracker.listUnreconciledReserveEpochs(objectId),
				unreconciledReserveEpochs(sourceReservations(source)),
				"open-reserve register diverged"
			);
		},
	});

	const signersOf = ({ inventory }) => quorumSigners(inventory.authorityChain, keys, inventory.epoch);
	const logEffect = (kind, { assetId, srcObjectId, nonce }) => insertEffect.run(kind, assetId, srcObjectId, nonce);
	const reservationOf = ({ inventory }, nonce) => {
		const record = inventory.reservations.find((candidate) => candidate.reservation.nonce === nonce);
		assert(record !== undefined, `unknown reservation ${nonce}`);
		return record;
	};
	/** Moves both saga ledgers past the epoch the inventory has just sealed. */
	const followSeal = ({ source, destination }, sealedEpoch, effect) => {
		assert.equal(sourceSealEpoch(source).sealedEpoch, sealedEpoch);
		destinationAdvanceEpoch(destination);
		effect(() => insertGeneration.run(`gen-${sealedEpoch}`, sealedEpoch));
	};
	/**
	 * The two saga halves remember peer handoffs separately, and the library does not connect them. An object that plays
	 * both roles must: otherwise a peer whose new authority was only seen while redeeming could still have its retired
	 * key's non-redemption attestation accepted by the source half. Call this with verified chains only.
	 */
	const shareHandoffs = ({ source, destination }, chain) => {
		const peerId = chain.pin.objectId;
		for (const { observedPeerHandoffs } of [source, destination]) {
			const merged = mergeObservedAuthorityHandoffs(observedPeerHandoffs.get(peerId) ?? [], chain);
			if (merged.length > 0) observedPeerHandoffs.set(peerId, merged);
		}
	};
	const settle = (effect, record, phase, apply) => {
		if (record.phase === phase) return { status: `already-${phase}` };
		apply();
		effect(() => {
			assert(tracker.reconcileReserve(objectId, record.reservationDigest), "reserve was not registered");
			logEffect(phase, record.reservation);
		});
		return { status: phase };
	};
	const finalize = (receipt) =>
		owner.mutate((state, effect) => {
			const record = reservationOf(state, receipt.nonce);
			return settle(effect, record, "finalized", () => {
				state.inventory.finalize(receipt);
				const destinationPin = pins[record.reservation.recipient];
				const result = sourceFinalizeReservation(state.source, receipt, destinationPin);
				assert(result.ok, `saga refused a receipt the inventory accepted: ${result.reason}`);
				shareHandoffs(state, receipt.dstAuthorityChain);
			});
		});
	const abort = (nonce, attestation) =>
		owner.mutate((state, effect) => {
			const record = reservationOf(state, nonce);
			return settle(effect, record, "aborted", () => {
				const { reservationDigest, reservation } = record;
				const result = sourceAbortReservation(state.source, {
					reservationDigest,
					...(attestation === null ? {} : { nonRedemption: attestation, pinnedDstTrust: pins[reservation.recipient] }),
				});
				if (!result.ok) {
					if (attestation !== null) assert.throws(() => state.inventory.abort(attestation), "inventory accepted it");
					throw new Refused(result.reason);
				}
				state.inventory.abort(attestation);
				shareHandoffs(state, attestation.dstAuthorityChain);
			});
		});
	const attest = (srcObjectId, nonce) =>
		owner.mutate((state, effect) => {
			const row = selectAnnounced.get(srcObjectId, nonce);
			assert(row !== undefined, "reservation was never announced");
			const record = decodeCanonical(new Uint8Array(row.bytes));
			const signers = signersOf(state);
			const result = destinationRecordNonRedemptionAndAttest(state.destination, {
				reservation: record.reservation,
				signers,
				dstAuthorityChain: state.inventory.authorityChain,
			});
			if (!result.ok) throw new Refused(result.reason);
			const attestation = state.inventory.attestNonRedemption(record, signers);
			assert.deepEqual(encodeCanonical(attestation), encodeCanonical(result.attestation), "attestations diverged");
			if (!result.alreadyTombstoned) effect(() => logEffect("tombstoned", record.reservation));
			return { status: "attested", attestation };
		});

	let archiveStore;
	const openArchive = async () => {
		if (archiveStore === undefined) {
			const { createNodeArchiveStorage } = await import("../../packages/storage-node/dist/src/archive.js");
			const archiveFilename = `${filename}.archive`;
			archiveStore = createNodeArchiveStorage({
				filename: archiveFilename,
				initialization: existsSync(archiveFilename) ? "reopen" : "create",
				objectId,
				pinnedGenesisAnchorDigest: genesisDigest,
				capacity: ARCHIVE_CAPACITY,
			});
		}
		return archiveStore;
	};

	return {
		"inventory.reserve": ({ assetId, to, nonce, ttlEpochs }) =>
			owner.mutate((state, effect) => {
				const record = state.inventory.reserve(assetId, pins[to], nonce, ttlEpochs);
				const mirrored = sourceReserveAsset(state.source, record.reservation, record.opRef);
				assert(mirrored.ok, `saga refused a reserve the inventory accepted: ${mirrored.reason}`);
				assert.equal(mirrored.record.reservationDigest, record.reservationDigest);
				effect(() => {
					tracker.recordOpenReserve(objectId, record.reservationDigest, record.reserveEpoch);
					logEffect("reserved", record.reservation);
				});
				return record;
			}),
		"inventory.announce": async ({ nonce }) => {
			const record = await owner.read((state) => reservationOf(state, nonce));
			return peer(record.reservation.recipient, "transfer.announce", { record });
		},
		"transfer.announce": ({ record }) =>
			owner.mutate((_state, effect) => {
				const { srcObjectId, nonce } = record.reservation;
				effect(() => insertAnnounced.run(srcObjectId, nonce, encodeCanonical(record)));
				return { status: "noted" };
			}),
		"inventory.seal": () =>
			owner.mutate(async (state, effect) => {
				const seal = await state.inventory.sealEpoch(signersOf(state));
				followSeal(state, seal.epoch, effect);
				return { sealedEpoch: seal.epoch, signatures: seal.signatures.length };
			}),
		"inventory.deliver": async ({ nonce }) => {
			const { to, cert } = await owner.read((state) => ({
				to: reservationOf(state, nonce).reservation.recipient,
				cert: state.inventory.mintTransferCert(nonce),
			}));
			const reply = await peer(to, "transfer.redeem", { cert });
			if (reply.status === "rejected") return { ...reply, mode: cert.cutProof.mode };
			const settled = await finalize(reply.receipt);
			return { status: reply.status, mode: cert.cutProof.mode, settled: settled.status };
		},
		"transfer.redeem": ({ cert }) =>
			owner.mutate((state, effect) => {
				const sourcePin = pins[playerByObjectId.get(cert.srcObjectId)];
				if (sourcePin === undefined) throw new Refused("unknown-source");
				const { inventory, source, destination } = state;
				const redeem = () => inventory.redeem(cert, sourcePin, signersOf(state));
				const result = destinationRedeemTransferCert(destination, cert, sourcePin);
				if (result.status === "rejected") {
					let inventoryReason;
					try {
						redeem();
					} catch (error) {
						inventoryReason = error.message;
					}
					assert(inventoryReason !== undefined, "inventory accepted a certificate the saga refused");
					throw new Refused(`${result.reason}; inventory: ${inventoryReason}`);
				}
				const receipt = redeem();
				shareHandoffs(state, cert.authorityChain);
				if (result.status === "redeemed") {
					const { assetId } = cert.reservation;
					assert(!source.activeAssets.has(assetId), "asset is already spendable here");
					source.activeAssets.set(assetId, playerId);
					effect(() => logEffect("redeemed", cert.reservation));
				}
				return { status: result.status, receipt };
			}),
		"inventory.attest": ({ from, nonce }) => attest(pins[from].objectId, nonce),
		// Answers a source that asks. Only an existing tombstone is certified again; asking never creates one.
		"transfer.nonRedemption": async ({ srcObjectId, nonce }) => {
			const tombstoned = await owner.read(({ destination }) =>
				destination.nonRedemptionTombstones.has(sagaTransferKey(srcObjectId, nonce))
			);
			return tombstoned ? attest(srcObjectId, nonce) : { status: "undecided" };
		},
		"inventory.reclaim": async ({ nonce }) => {
			const record = await owner.read((state) => reservationOf(state, nonce));
			const reply = await peer(record.reservation.recipient, "transfer.nonRedemption", {
				srcObjectId: objectId,
				nonce,
			});
			return reply.status === "attested" ? abort(nonce, reply.attestation) : reply;
		},
		"transfer.abort": ({ nonce, attestation }) => abort(nonce, attestation),
		"inventory.rotate": () =>
			owner.mutate((state) => {
				const { inventory } = state;
				inventory.rotateAuthority(config.nextAuthority, signersOf(state));
				const { nextAuthorityDigest, effectiveEpoch } = inventory.authorityChain.handoffs.at(-1);
				assert.equal(nextAuthorityDigest, authoritySetDigest(config.nextAuthority));
				return { effectiveEpoch };
			}),
		"inventory.archive": ({ nonce }) =>
			owner.mutate(async (state, effect) => {
				const { inventory } = state;
				const checkpoint = decodeCanonical(inventory.serialize()).state;
				const liveCert = inventory.mintTransferCert(nonce);
				const cut = checkpoint.cuts.find((candidate) => candidate.seal.epoch === liveCert.epoch);
				const signers = signersOf(state);
				const seal = await inventory.archiveEpoch(liveCert.epoch, signers);
				const archived = await archiveEpochAndUpgradeTransferCert({
					liveCert,
					exactCanonicalEpochAnchorPreimageBytes: inventoryEpochAnchor(checkpoint, cut),
					transferRecords: cut.log,
					successor: seal,
					authorityChain: inventory.authorityChain,
					signers,
					limits: ARCHIVE_LIMITS,
				});
				// Two different seals for one epoch would be an equivocation, so the bridge must reproduce this one exactly.
				assert.deepEqual(encodeCanonical(archived.archiveRootSealCert), encodeCanonical(seal));
				const { asset, intentDigest } = liveCert;
				assert.deepEqual(
					encodeCanonical({ ...archived.archivedCert, asset, intentDigest }),
					encodeCanonical(inventory.mintTransferCert(nonce)),
					"bridge and inventory archived different certificates"
				);
				const tree = await buildMerkleTree(archived.indexEntries);
				assert.equal(bytesToHex(tree.root), archived.archiveIndexRoot);
				// The archive tier is a separate database. It commits first, and the append is repeatable after a crash.
				const position = await storeArchive(await openArchive(), archived, genesisDigest);
				followSeal(state, seal.epoch, effect);
				effect(() =>
					db
						.prepare("INSERT INTO archive_manifest VALUES(1,?,?,?,?,?,?)")
						.run(position.root, position.size, position.lastOrdinal, position.revision, liveCert.epoch, seal.epoch)
				);
				return { archivedEpoch: liveCert.epoch, sealedEpoch: seal.epoch, archiveIndexRoot: position.root };
			}),
		"inventory.release": ({ generationId }) =>
			owner.read(async ({ inventory }) => {
				const { createArchiveStorageSegmentProvider, releaseRollbackGeneration, rollbackPolicyDigest } = await import(
					"@ts-drp/node/v3-room"
				);
				const store = await openArchive();
				const { root } = (await store.inspect()).position;
				const connection = new DatabaseSync(filename, { timeout: 5_000 });
				try {
					const census = rollbackCensus(objectId, rollbackPolicyDigest);
					const maintenance = createSqliteRollbackMaintenance(
						connection,
						0,
						withSqliteOpenReserveEpochs(connection, census)
					);
					const { unreconciledReserveEpochs: openEpochs } = await maintenance.observe(generationId);
					const result = await releaseRollbackGeneration(
						{
							local: createArchiveStorageSegmentProvider({ store, objectId, readEpoch: () => inventory.epoch }),
							limits: ARCHIVE_LIMITS,
							current: () => ({ objectId, root, epoch: inventory.epoch }),
						},
						{ maintenance, generationId, receipts: [] }
					);
					return { result, openEpochs };
				} finally {
					connection.close();
				}
			}),
		"inventory.inspect": () => owner.read(() => readInventorySnapshot(db)),
	};
}

/** The committed inventory state of a database, for a live shard as well as for the files of a killed one. */
export function readInventorySnapshot(db) {
	return {
		inventory: readStateRow(db, "inventory"),
		source: readStateRow(db, "source"),
		destination: readStateRow(db, "destination"),
		effects: db
			.prepare("SELECT kind, asset_id, src_object_id, nonce FROM saga_effects ORDER BY seq")
			.all()
			.map((row) => ({ kind: row.kind, assetId: row.asset_id, srcObjectId: row.src_object_id, nonce: row.nonce })),
	};
}

// --- Process --------------------------------------------------------------------------------------------------

const ROLES = Object.freeze({ guild: guildShard, channel: channelShard, zone: zoneShard, inventory: inventoryShard });

async function serve(methods) {
	const answer = async (socket) => {
		let reply;
		const { method, params } = decodeFrame(await readFrame(socket));
		try {
			assert(Object.hasOwn(methods, method), `unknown method ${method}`);
			reply = encodeFrame({ ok: true, value: (await methods[method](params)) ?? null });
		} catch (error) {
			reply = encodeFrame({ ok: false, error: error instanceof Error ? error.message : String(error) });
		}
		socket.end(reply);
	};
	const server = createServer((socket) => {
		socket.on("error", () => socket.destroy());
		answer(socket).catch(() => socket.destroy());
	});
	server.listen(0, "127.0.0.1");
	await once(server, "listening");
	return server.address().port;
}

async function main() {
	// The parent holds our stdin open. When it dies, even by SIGKILL, stdin ends and so do we.
	process.stdin.once("end", () => process.exit(0));
	const lines = createInterface({ input: process.stdin });
	const [line] = await once(lines, "line");
	const { role, filename, reopen, routes, config } = decodeCanonical(
		new Uint8Array(Buffer.from(line, "base64")),
		WIRE_LIMITS
	);
	const db = openDatabase(filename, reopen);
	const peer = async (name, method, params) => {
		assert(Object.hasOwn(routes, name), `no route to ${name}`);
		return request(routes[name], method, params);
	};
	const port = await serve(ROLES[role]({ db, reopen, config, peer, filename }));
	process.stdout.write(`${JSON.stringify({ port })}\n`);
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
	main().catch((error) => {
		console.error(error);
		process.exit(1);
	});
}
