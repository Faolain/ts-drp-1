/* eslint-disable @typescript-eslint/explicit-function-return-type, jsdoc/require-jsdoc -- Plain JavaScript CLI runner of the Track S cross-shard chaos harness. */
import { ed25519 } from "@noble/curves/ed25519.js";
import { encodeCanonical } from "@ts-drp/canonical";
import {
	assertGlobalAssetConservation,
	assertZoneHoldsNoConservedAssets,
	bytesToHex,
	checkConservationInvariants,
	createObjectTrustPin,
	deriveCreatorBoundObjectId,
	deserializeDestinationSagaShard,
	deserializeSourceSagaShard,
	encodeCanonicalGuildAclSnapshot,
	mintDestinationNonRedemptionAttestation,
	mintEpochSealCert,
	mintGuildStateCert,
	PlayerInventoryObject,
	sagaTransferKey,
	signDomainPayload,
	sourceExpiredReservations,
	sourceReservations,
	ZoneWorldShard,
} from "@ts-drp/sharding";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { performance } from "node:perf_hooks";
import { createInterface } from "node:readline";
import { DatabaseSync } from "node:sqlite";
import { pathToFileURL } from "node:url";

import {
	CHANNEL_OPERATION_DOMAIN,
	decodeFrame,
	exchangeFrame,
	GUILD_OPERATION_DOMAIN,
	readFrame,
	readInventorySnapshot,
	request,
} from "./track-s-cross-shard-worker.mjs";

// Track S cross-shard chaos: nine shards in nine OS processes, each with its own SQLite database, talking over
// loopback TCP. This process drives the workload, injects every fault from outside, and audits conservation.
//
// Shard-to-shard traffic passes through one TCP proxy per directed link, which can drop, duplicate, delay or replay a
// frame, or SIGKILL the receiver once its reply proves that it committed. The shards contain no fault hooks.
//
// Limits of what this proves. The three realm signers of an inventory live in that inventory's process: the quorum is
// real cryptography, not three independent machines. SIGKILL proves recovery from process death, not from power loss.
// The trade is two linked one-way transfers. Each is conserved, but the pair is not an atomic swap across processes,
// because `BilateralInventoryTradeCoordinator` needs both inventories in one process.

const WORKER = resolve(import.meta.dirname, "track-s-cross-shard-worker.mjs");
const START_TIMEOUT_MS = 30_000;
/** A fault must be hit this soon after it is injected. Longer than a request, so the request fails first. */
const FAULT_TIMEOUT_MS = 45_000;
/** A held frame is delivered or given up this soon after it was caught. */
const HOLD_TIMEOUT_MS = 90_000;
/** Whole run, cleanup excluded. Callers with a time limit of their own must allow for more than this. */
export const TRACK_S_DEADLINE_MS = 150_000;
export const TRACK_S_DEFAULT_SEED = 0x7a5;
export const TRACK_S_PLAYERS = Object.freeze(["alice", "bob", "carol", "dave"]);
export const TRACK_S_ASSETS = Object.freeze({ alice: "sword-1", bob: "shield-2", carol: "relic-3", dave: "crown-4" });
export const TRACK_S_ZONES = Object.freeze(["town-square", "dungeon"]);
export const TRACK_S_CHANNELS = Object.freeze({ general: "#general", raid: "#raid-chat" });

// --- Deterministic inputs -------------------------------------------------------------------------------------

function seededRandom(seed) {
	let state = seed >>> 0;
	return (limit) => {
		state = (state + 0x6d2b79f5) >>> 0;
		let t = state;
		t = Math.imul(t ^ (t >>> 15), t | 1);
		t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
		return ((t ^ (t >>> 14)) >>> 0) % limit;
	};
}

function shuffled(values, random) {
	const result = [...values];
	for (let i = result.length - 1; i > 0; i--) {
		const j = random(i + 1);
		[result[i], result[j]] = [result[j], result[i]];
	}
	return result;
}

function deriveKey(seed, signerId) {
	const secretKey = new Uint8Array(createHash("sha256").update(`track-s-chaos:${seed}:${signerId}`).digest());
	return { signerId, secretKey, publicKey: ed25519.getPublicKey(secretKey) };
}

const signerKey = ({ signerId, secretKey }) => ({ signerId, secretKey });
const authorityOf = (profile, quorum, keys) => ({
	profile,
	quorum,
	signers: keys.map(({ signerId, publicKey }) => ({ id: signerId, publicKey })),
});

// --- Processes ------------------------------------------------------------------------------------------------

export class ShardProcess {
	constructor(name, directory, launch, stats) {
		this.name = name;
		this.filename = join(directory, `${name}.sqlite`);
		this.launch = launch;
		this.stats = stats;
		this.child = undefined;
		this.port = undefined;
	}

	get alive() {
		return this.child !== undefined && this.child.exitCode === null && this.child.signalCode === null;
	}

	/**
	 * Starts the shard on its database.
	 * @param options - Start options.
	 * @param options.reopen - Whether the database must already exist (`true`) or must not (`false`).
	 */
	async start({ reopen }) {
		assert.equal(typeof reopen, "boolean", "reopen must be explicit");
		assert(!this.alive, `${this.name} is already running`);
		// No process may start after the cleanup has collected them.
		this.stats.cancellation?.throwIfAborted();
		assert.equal(existsSync(this.filename), reopen, `${this.name}: unexpected database presence (reopen=${reopen})`);
		// Only what Node needs. Vitest's NODE_OPTIONS and loaders must not leak into a shard.
		const env = Object.fromEntries(
			["HOME", "PATH", "SystemRoot", "TEMP", "TMP", "TMPDIR"].flatMap((key) =>
				process.env[key] === undefined ? [] : [[key, process.env[key]]]
			)
		);
		const child = spawn(process.execPath, ["--no-warnings", WORKER], { env, stdio: ["pipe", "pipe", "pipe"] });
		this.child = child;
		this.stats.children.push(child);
		let stderr = "";
		child.stderr.setEncoding("utf8").on("data", (chunk) => (stderr = (stderr + chunk).slice(-4_000)));
		child.stdin.on("error", () => undefined); // EPIPE after a SIGKILL
		const launch = { ...this.launch, filename: this.filename, reopen };
		child.stdin.write(`${Buffer.from(encodeCanonical(launch)).toString("base64")}\n`);
		const timer = setTimeout(() => child.kill("SIGKILL"), START_TIMEOUT_MS);
		try {
			const ready = once(createInterface({ input: child.stdout }), "line").then(([line]) => JSON.parse(line));
			const died = once(child, "exit").then(([code, signal]) => {
				throw new Error(`${this.name} exited during start (${code ?? signal}): ${stderr}`);
			});
			died.catch(() => undefined);
			this.port = (await Promise.race([ready, died])).port;
		} finally {
			clearTimeout(timer);
		}
	}

	/** Real process death. Resolves once the kernel has reaped the process and its database is closed. */
	async sigkill() {
		assert(this.alive, `${this.name} is not running`);
		const exited = once(this.child, "exit");
		assert(this.child.kill("SIGKILL"));
		const [, signal] = await exited;
		assert.equal(signal, "SIGKILL");
		this.stats.sigkills.push(this.name);
	}

	async respawn() {
		const previous = this.child.pid;
		await this.start({ reopen: true });
		assert.notEqual(this.child.pid, previous);
		this.stats.respawns++;
	}

	async call(method, params) {
		assert(this.alive, `${this.name} is not running`);
		// Canonical decoding yields objects without a prototype, which strict comparison with a literal rejects.
		return { ...(await request(this.port, method, params)) };
	}

	/** Reads the files a dead process left behind, without starting it. */
	readDead(read) {
		assert(!this.alive, `${this.name} is still running`);
		const db = new DatabaseSync(this.filename, { readOnly: true });
		try {
			return read(db);
		} finally {
			db.close();
		}
	}
}

// --- Faulty network -------------------------------------------------------------------------------------------

/**
 * A promise that settles in bounded time: with a result, with an error, or by its own timeout. It may be rejected
 * long before anyone awaits it, which must not count as an unhandled rejection.
 */
function bounded(timeoutMs, description) {
	const pending = Promise.withResolvers();
	pending.promise.catch(() => undefined);
	const timer = setTimeout(() => pending.reject(new Error(`${description} timed out`)), timeoutMs);
	const settle = (finish) => (value) => {
		clearTimeout(timer);
		finish(value);
	};
	return { promise: pending.promise, resolve: settle(pending.resolve), reject: settle(pending.reject) };
}

/** One directed link. The sender only knows this proxy's port, so the receiver may die and return on another one. */
export class FaultyLink {
	constructor(from, target, stats, { faultTimeoutMs = FAULT_TIMEOUT_MS, holdTimeoutMs = HOLD_TIMEOUT_MS } = {}) {
		this.name = `${from}->${target.name}`;
		this.target = target;
		this.stats = stats;
		this.faultTimeoutMs = faultTimeoutMs;
		this.holdTimeoutMs = holdTimeoutMs;
		this.partitioned = false;
		this.closed = false;
		this.faults = [];
		/** Every promise that waits on this link. All of them are rejected when it closes. */
		this.pending = new Set();
		this.sockets = new Set();
		this.log = [];
		this.server = createServer((socket) => {
			this.sockets.add(socket);
			socket.once("close", () => this.sockets.delete(socket));
			socket.on("error", () => socket.destroy());
			this.#carry(socket).catch(() => socket.destroy());
		});
		this.server.on("error", (error) => this.#rejectPending(error));
	}

	async open() {
		this.server.listen(0, "127.0.0.1");
		await once(this.server, "listening");
		this.port = this.server.address().port;
	}

	#wait(timeoutMs, description) {
		const waiting = bounded(timeoutMs, `${this.name}: ${description}`);
		this.pending.add(waiting);
		const forget = () => this.pending.delete(waiting);
		waiting.promise.then(forget, forget);
		if (this.closed) waiting.reject(new Error(`${this.name} is closed`));
		return waiting;
	}

	#rejectPending(error) {
		for (const waiting of [...this.pending]) waiting.reject(error);
	}

	/** Applies `fault` to the next frame that carries `method`. Resolves with what happened. */
	inject(kind, method) {
		const outcome = this.#wait(this.faultTimeoutMs, `${kind} of ${method}`);
		const fault = { kind, method, outcome };
		this.faults.push(fault);
		// A fault that was given up must not hit a later frame.
		outcome.promise.catch(() => {
			this.faults = this.faults.filter((candidate) => candidate !== fault);
		});
		return outcome.promise;
	}

	async #carry(socket) {
		if (this.partitioned || this.closed) {
			if (this.partitioned) this.stats.droppedConnections++;
			socket.destroy();
			return;
		}
		const frame = await readFrame(socket);
		const { method } = decodeFrame(frame);
		const index = this.faults.findIndex((fault) => fault.method === method);
		const [fault] = index === -1 ? [] : this.faults.splice(index, 1);
		try {
			if (fault?.kind === "hold") await this.#hold(socket, method, frame, fault.outcome);
			else await this.#deliver(socket, method, frame, fault);
		} catch (error) {
			fault?.outcome.reject(error);
			throw error;
		}
	}

	async #hold(socket, method, frame, outcome) {
		const released = this.#wait(this.holdTimeoutMs, `release of a held ${method}`);
		const delivered = this.#wait(this.holdTimeoutMs, `delivery of a held ${method}`);
		outcome.resolve({
			release: () => {
				released.resolve();
				return delivered.promise;
			},
		});
		try {
			await released.promise;
			this.stats.delayedFrames++;
			// The frame arrives even if its sender has died in the meantime.
			const reply = await this.replay(method, frame);
			socket.end(reply);
			delivered.resolve(decodeFrame(reply).value);
		} catch (error) {
			delivered.reject(error);
			throw error;
		}
	}

	async #deliver(socket, method, frame, fault) {
		const deliveries = [this.replay(method, frame)];
		if (fault?.kind === "duplicate") {
			this.stats.duplicatedFrames++;
			deliveries.push(this.replay(method, frame));
		}
		const replies = await Promise.all(deliveries);
		if (fault?.kind === "crash-after-commit") {
			// The reply proves the commit. The receiver dies, and the sender never learns the outcome.
			await this.target.sigkill();
			this.stats.lostReplies++;
			socket.destroy();
		} else {
			socket.end(replies[0]);
		}
		fault?.outcome.resolve({ replies: replies.map((reply) => decodeFrame(reply).value) });
	}

	/** Sends a raw frame to the receiver, now. */
	replay(method, frame) {
		this.log.push({ method, frame });
		return exchangeFrame(this.target.port, frame);
	}

	lastFrame(method) {
		const entry = this.log.findLast((candidate) => candidate.method === method);
		assert(entry !== undefined, `${this.name} carried no ${method}`);
		return entry.frame;
	}

	/** Rejects everything that waits on this link and frees its port. Also right for a link that never opened. */
	async close(reason = new Error(`${this.name} is closed`)) {
		this.closed = true;
		this.#rejectPending(reason);
		const closed = new Promise((resolveClose) => this.server.close(() => resolveClose()));
		for (const socket of this.sockets) socket.destroy();
		await closed;
	}
}

// --- Cluster --------------------------------------------------------------------------------------------------

/**
 * Describes the nine shards and opens the proxies between them. No process is started.
 * @param directory - Directory for the shard databases.
 * @param seed - Workload seed.
 * @param stats - Counters, child processes and proxies of the run. A proxy is registered in `stats.links` before it
 * opens, so that the caller can close it even when this function throws.
 * @returns The cluster.
 */
export async function createCluster(directory, seed, stats) {
	const random = seededRandom(seed);
	const key = (signerId) => deriveKey(seed, signerId);
	const guildCreator = key("guild-creator");
	const guildSigners = ["guild-bft-1", "guild-bft-2", "guild-bft-3"].map(key);
	const realmSigners = ["realm-1", "realm-2", "realm-3"].map(key);
	const aliceCreator = key("alice-creator");
	const admin = key("guild-admin");
	const authors = Object.fromEntries(TRACK_S_PLAYERS.map((player) => [player, key(`author-${player}`)]));
	const realmAuthority = authorityOf("bft-quorum", 2, realmSigners);

	const guildGenesis = authorityOf("creator-certified", 1, [guildCreator]);
	const guildPin = createObjectTrustPin({
		objectId: deriveCreatorBoundObjectId("guild", guildCreator.publicKey, "guild-1"),
		genesisAuthority: guildGenesis,
		creatorBoundNamespace: "guild",
		creatorBoundSalt: "guild-1",
	});
	// Alice starts under a creator key, so that the last phase can retire it. The others start under the realm quorum.
	const genesis = (player) =>
		player === "alice" ? authorityOf("creator-certified", 1, [aliceCreator]) : realmAuthority;
	const pins = Object.fromEntries(
		TRACK_S_PLAYERS.map((player) => {
			const authority = genesis(player);
			return [player, new PlayerInventoryObject(player, authority.signers[0].publicKey, [], 0, authority).pin];
		})
	);

	const launches = {
		"guild-1": {
			role: "guild",
			config: {
				pin: guildPin,
				keys: [guildCreator, ...guildSigners].map(signerKey),
				nextAuthority: authorityOf("bft-quorum", 2, guildSigners),
				initialAcl: {
					kind: "drp-v3-latched-acl",
					version: 2,
					epoch: 0,
					objectId: guildPin.objectId,
					permissionless: false,
					members: [{ author: bytesToHex(admin.publicKey), finalityKey: null, groups: ["admin"] }],
				},
			},
		},
		...Object.fromEntries(
			Object.keys(TRACK_S_CHANNELS).map((name) => [
				name,
				{ role: "channel", config: { channelObjectId: `channel:${name}`, guildTrustPin: guildPin } },
			])
		),
		...Object.fromEntries(
			TRACK_S_ZONES.map((name) => [
				name,
				{ role: "zone", config: { zoneObjectId: `zone:${name}`, zoneSigner: signerKey(key("zone-authority")) } },
			])
		),
		...Object.fromEntries(
			TRACK_S_PLAYERS.map((player) => [
				player,
				{
					role: "inventory",
					config: {
						playerId: player,
						pins,
						genesisAuthority: genesis(player),
						nextAuthority: realmAuthority,
						keys: (player === "alice" ? [aliceCreator, ...realmSigners] : realmSigners).map(signerKey),
						assets: [
							{
								assetId: TRACK_S_ASSETS[player],
								kind: "unique-item",
								quantity: 1,
								metadataDigest: createHash("sha256").update(TRACK_S_ASSETS[player]).digest("hex"),
							},
						],
					},
				},
			])
		),
	};
	const shards = {};
	const { links } = stats;
	const routesOf = {
		"guild-1": Object.keys(TRACK_S_CHANNELS),
		"town-square": ["dungeon"],
		"dungeon": ["town-square"],
		...Object.fromEntries(TRACK_S_PLAYERS.map((p) => [p, TRACK_S_PLAYERS.filter((other) => other !== p)])),
	};
	for (const [name, launch] of Object.entries(launches)) {
		shards[name] = new ShardProcess(name, directory, { ...launch, routes: {} }, stats);
	}
	for (const [from, targets] of Object.entries(routesOf)) {
		for (const to of targets) {
			const link = new FaultyLink(from, shards[to], stats);
			// A proxy opened after the cleanup has started would never be closed.
			stats.cancellation?.throwIfAborted();
			links[link.name] = link;
			await link.open();
			shards[from].launch.routes[to] = link.port;
		}
	}
	return { shards, links, pins, restored: new Map(), random, authors, admin, guildPin, guildCreator, aliceCreator };
}

function setPartition({ links }, a, b, partitioned) {
	links[`${a}->${b}`].partitioned = partitioned;
	links[`${b}->${a}`].partitioned = partitioned;
}

// --- Conservation audit ---------------------------------------------------------------------------------------

/** Restoring verifies every signature in a checkpoint. Bytes that passed once are not verified again. */
function restoreInventory({ restored, pins }, player, bytes) {
	const key = `${player}:${createHash("sha256").update(bytes).digest("hex")}`;
	if (!restored.has(key)) restored.set(key, PlayerInventoryObject.restore(bytes, pins[player]));
	return restored.get(key);
}

function openSnapshot(cluster, player, snapshot) {
	return {
		inventory: restoreInventory(cluster, player, snapshot.inventory),
		source: deserializeSourceSagaShard(snapshot.source),
		destination: deserializeDestinationSagaShard(snapshot.destination),
		effects: snapshot.effects,
	};
}

/**
 * Explains every entry of every destination ledger, starting from the entries and not from the transfers a source
 * remembers. `checkConservationInvariants` only looks at transfers that some source reserved, so an asset, redemption
 * or tombstone that appeared out of nowhere would escape it.
 * @param states - Opened snapshot of each player.
 * @param genesis - Asset each player started with.
 * @returns How many entries were explained.
 * @throws {AssertionError} When an entry has no lawful origin, or an arrived asset has vanished or been copied.
 */
export function auditDestinationLedgers(states, genesis = TRACK_S_ASSETS) {
	const known = new Set(Object.values(genesis));
	const reservations = new Map();
	for (const [player, { source }] of Object.entries(states)) {
		for (const record of sourceReservations(source)) {
			const { srcObjectId, nonce } = record.reservation;
			assert.equal(srcObjectId, source.objectId, `${player} holds a reservation of another source`);
			reservations.set(sagaTransferKey(srcObjectId, nonce), record);
		}
	}
	const explained = { owned: 0, redeemed: 0, tombstones: 0 };
	const spendable = new Map();
	for (const [player, { source, destination, effects }] of Object.entries(states)) {
		const label = (key) => `${player}: ${key.replace("\0", "/")}`;
		const effectKeys = (kind) =>
			effects.filter((e) => e.kind === kind).map((e) => sagaTransferKey(e.srcObjectId, e.nonce));
		/** The reservation a ledger entry decided, which must name this player and still be compatible with it. */
		const origin = (key, reservationDigest, phases) => {
			const record = reservations.get(key);
			assert(record !== undefined, `${label(key)} has no reservation at its source`);
			assert.equal(record.reservationDigest, reservationDigest, `${label(key)} decided another reservation`);
			assert.equal(record.reservation.dstObjectId, destination.objectId, `${label(key)} was sent elsewhere`);
			assert.equal(record.reservation.recipient, player, `${label(key)} was sent to someone else`);
			assert(record.sealedAtEpoch !== undefined, `${label(key)} was decided before its reserve sealed`);
			assert(phases.includes(record.phase), `${label(key)} contradicts its source, which has it ${record.phase}`);
			return record;
		};

		const arrivals = new Map();
		for (const [key, { reservation, reservationDigest }] of destination.redeemedByKey) {
			const { reservation: reserved } = origin(key, reservationDigest, ["reserved", "finalized"]);
			assert.deepEqual({ ...reservation }, { ...reserved }, `${label(key)} was redeemed with other terms`);
			assert(!destination.nonRedemptionTombstones.has(key), `${label(key)} is both redeemed and refused`);
			assert(!arrivals.has(reserved.assetId), `${player} redeemed ${reserved.assetId} twice`);
			arrivals.set(reserved.assetId, key);
			explained.redeemed++;
		}
		for (const [key, { reservationDigest }] of destination.nonRedemptionTombstones) {
			origin(key, reservationDigest, ["reserved", "aborted"]);
			explained.tombstones++;
		}
		assert.deepEqual(
			effectKeys("redeemed").sort(),
			[...destination.redeemedByKey.keys()].sort(),
			`${player}: redeemed`
		);
		assert.deepEqual(
			effectKeys("tombstoned").sort(),
			[...destination.nonRedemptionTombstones.keys()].sort(),
			`${player}: tombstoned`
		);

		// A saga destination starts empty here: genesis assets are held by the source half.
		const departed = new Set(
			sourceReservations(source)
				.filter((record) => record.phase !== "aborted")
				.map((record) => record.reservation.assetId)
		);
		for (const [asset, holder] of destination.ownedAssets) {
			assert(known.has(asset), `${player} owns the phantom asset ${asset}`);
			assert.equal(holder, player, `${player} holds ${asset} for ${holder}`);
			assert(arrivals.has(asset), `${player} owns ${asset}, which no transfer brought`);
			assert(source.activeAssets.has(asset) || departed.has(asset), `${asset} reached ${player} and vanished`);
			explained.owned++;
		}
		assert.equal(destination.ownedAssets.size, arrivals.size, `${player} lost an arrived asset`);

		for (const [asset, holder] of source.activeAssets) {
			assert(known.has(asset), `${player} can spend the phantom asset ${asset}`);
			assert.equal(holder, player, `${player} can spend ${asset} of ${holder}`);
			assert(genesis[player] === asset || arrivals.has(asset), `${player} can spend ${asset} without a lawful origin`);
			assert(!spendable.has(asset), `${asset} is spendable by both ${spendable.get(asset)} and ${player}`);
			spendable.set(asset, player);
		}
	}
	return explained;
}

/**
 * Reads the committed state of every inventory and zone, and counts each asset in four independent ways: the
 * inventory library's own oracle, a direct count over the saga ledgers, the I1-I4 checker for every transfer, and an
 * explanation of every destination ledger entry.
 * A dead shard is read from its files.
 */
async function audit(cluster, label, audits) {
	const { shards, pins } = cluster;
	const states = Object.fromEntries(
		await Promise.all(
			TRACK_S_PLAYERS.map(async (player) => {
				const shard = shards[player];
				const snapshot = shard.alive ? await shard.call("inventory.inspect") : shard.readDead(readInventorySnapshot);
				return [player, openSnapshot(cluster, player, snapshot)];
			})
		)
	);
	const assets = Object.values(TRACK_S_ASSETS);
	const expected = Object.fromEntries(assets.map((asset) => [asset, 1]));
	const byLibrary = assertGlobalAssetConservation(Object.values(states).map((state) => state.inventory));
	assert.deepEqual(Object.fromEntries([...byLibrary].sort()), Object.fromEntries(Object.entries(expected).sort()));

	const ledgerEntries = auditDestinationLedgers(states);
	const locations = Object.fromEntries(assets.map((asset) => [asset, []]));
	let transfers = 0;
	for (const [player, { source }] of Object.entries(states)) {
		for (const asset of source.activeAssets.keys()) locations[asset].push(player);
		for (const { reservation, reservationDigest, phase } of sourceReservations(source)) {
			const { assetId, srcObjectId, nonce, recipient } = reservation;
			const { destination, effects } = states[recipient];
			const arrived = destination.redeemedByKey.get(sagaTransferKey(srcObjectId, nonce));
			if (phase === "reserved" && arrived?.reservationDigest !== reservationDigest) {
				locations[assetId].push(`${player} (escrow for ${recipient})`);
			}
			const historyLog = [...states[player].effects, ...effects].filter((e) => e.srcObjectId === srcObjectId);
			const check = checkConservationInvariants({
				assetId,
				sourceState: source,
				destinationState: destination,
				historyLog,
			});
			assert(check.ok, `${label}: ${JSON.stringify(check)}`);
			transfers++;
		}
	}
	const counts = Object.fromEntries(Object.entries(locations).map(([asset, places]) => [asset, places.length]));
	assert.deepEqual(counts, expected, `${label}: ${JSON.stringify(locations)}`);

	const presence = {};
	for (const name of TRACK_S_ZONES) {
		const { bytes } = await shards[name].call("zone.snapshot");
		const zone = ZoneWorldShard.restore(bytes);
		assertZoneHoldsNoConservedAssets(zone);
		for (const asset of assets) assert(!Buffer.from(bytes).includes(asset), `${name} mentions ${asset}`);
		for (const [player, { inventoryObjectId }] of zone.playerPositions) {
			assert.equal(inventoryObjectId, pins[player].objectId);
			assert.equal(presence[player], undefined, `${player} is in two zones`);
			presence[player] = name;
		}
	}
	const holders = Object.fromEntries(Object.entries(locations).map(([asset, [place]]) => [asset, place]));
	audits.push({ label, counts, holders, presence, transfersChecked: transfers, ledgerEntries, assetsInZones: 0 });
	return states;
}

async function rejection(promise) {
	const reply = await promise;
	assert.equal(reply.status, "rejected", JSON.stringify(reply));
	return reply.reason;
}

// --- Phase 1: guild revocation and authority handoff ------------------------------------------------------------

async function guildRevocation(cluster) {
	const { shards, links, authors, admin, guildPin, guildCreator, random } = cluster;
	const guild = shards["guild-1"];
	const channels = Object.keys(TRACK_S_CHANNELS);
	let messages = 0;
	const post = (channel, player) => {
		const author = bytesToHex(authors[player].publicKey);
		const operation = { action: "post-message", body: `hello from ${player}`, messageId: `m-${++messages}` };
		const payload = { channelObjectId: `channel:${channel}`, author, operation };
		const signature = signDomainPayload(CHANNEL_OPERATION_DOMAIN, payload, authors[player].secretKey);
		return shards[channel].call("channel.submit", { author, operation, signature });
	};
	const stage = (kind, player) => {
		const target = bytesToHex(authors[player].publicKey);
		const operation = { actor: bytesToHex(admin.publicKey), group: "writer", kind, target };
		const signature = signDomainPayload(GUILD_OPERATION_DOMAIN, operation, admin.secretKey);
		return guild.call("guild.stage", { operation, signature });
	};
	const publish = async () => {
		for (const channel of shuffled(channels, random)) {
			assert.equal((await guild.call("guild.publish", { to: channel })).status, "accepted");
		}
	};
	const expectPosts = async (player, expected) => {
		for (const channel of channels) {
			const reply = await post(channel, player);
			assert.equal(reply.reason ?? reply.status, expected, `${player} in ${channel}`);
		}
	};

	// Epoch 0 closes without writers. The grants take effect in epoch 1.
	for (const player of shuffled(TRACK_S_PLAYERS, random)) await stage("grant", player);
	await guild.call("guild.seal");
	await publish();
	await expectPosts("dave", "author-revoked-or-unauthorized");
	const granted = await guild.call("guild.seal");
	await publish();
	for (const player of TRACK_S_PLAYERS) await expectPosts(player, "accepted");

	// Epoch 2: the quorum takes over, and Dave is revoked for epoch 3.
	const { effectiveEpoch: handoffEpoch } = await guild.call("guild.rotate");
	const { effectiveEpoch: revokedFrom } = await stage("revoke", "dave");
	const handedOver = await guild.call("guild.seal");
	assert.equal(handedOver.sealedEpoch, handoffEpoch);
	assert.equal(handedOver.cert.sealCert.signatures.length, 2);
	await publish();
	const revoked = await guild.call("guild.seal");
	assert.equal(revoked.sealedEpoch, revokedFrom);
	// A certificate delivered twice must change nothing.
	const duplicate = links["guild-1->raid"].inject("duplicate", "channel.updateGuildCert");
	await publish();
	assert.deepEqual(
		(await duplicate).replies.map((reply) => reply.status),
		["accepted", "accepted"]
	);

	// The retired creator reinstates Dave in a later epoch, and leaves its own replacement out of the chain.
	const forgedEpoch = revoked.sealedEpoch + 1;
	const forgedAcl = {
		kind: "drp-v3-latched-acl",
		version: 2,
		epoch: forgedEpoch,
		objectId: guildPin.objectId,
		permissionless: false,
		members: [{ author: bytesToHex(authors.dave.publicKey), finalityKey: null, groups: ["admin", "writer"] }],
	};
	const forged = forgeGuildCert(guildPin, guildCreator, forgedAcl);
	const reasons = {};
	const attack = async (when) => {
		await expectPosts("dave", "author-revoked-or-unauthorized");
		for (const channel of channels) {
			const update = (cert) => rejection(shards[channel].call("channel.updateGuildCert", { cert }));
			assert.equal(await update(granted.cert), "stale-guild-epoch");
			assert.equal(await update(forged), "guild-authority-superseded");
			reasons[`${channel} ${when}`] = [
				"author-revoked-or-unauthorized",
				"stale-guild-epoch",
				"guild-authority-superseded",
			];
		}
		await expectPosts("dave", "author-revoked-or-unauthorized");
	};
	await attack("live");

	const before = await shards.raid.call("channel.inspect");
	await shards.raid.sigkill();
	await shards.raid.respawn();
	assert.deepEqual(await shards.raid.call("channel.inspect"), before);
	assert.equal(before.observedHandoffs, 1);
	await attack("after SIGKILL");
	await expectPosts("alice", "accepted");
	return {
		handoffEpoch,
		revocationLagEpochs: revokedFrom - handedOver.sealedEpoch,
		rejections: reasons,
		messagesSurvivingSigkill: before.messages.length,
	};
}

function forgeGuildCert(pin, creator, acl) {
	const authorityChain = { pin, handoffs: [] };
	const seal = (aclDigest) =>
		mintEpochSealCert({
			objectId: pin.objectId,
			epoch: acl.epoch,
			cutDigest: "11".repeat(32),
			aclDigest,
			archiveIndexRoot: "22".repeat(32),
			archiveIndexSize: 1,
			authorityEpoch: 0,
			authority: pin.genesisAuthority,
			signers: [signerKey(creator)],
		});
	const { aclDigest } = encodeCanonicalGuildAclSnapshot(acl);
	// Minting verifies the result, so this certificate is flawless apart from the handoff it leaves out.
	return mintGuildStateCert({
		guildObjectId: pin.objectId,
		guildEpoch: acl.epoch,
		acl,
		sealCert: seal(aclDigest),
		authorityChain,
	});
}

// --- Phase 2: trade across a zone crossing and a crash ------------------------------------------------------------

async function tradeAcrossZones(cluster, audits) {
	const { shards, links, pins, random } = cluster;
	const { alice, bob } = shards;
	const town = shards["town-square"];
	const position = () => ({ x: random(100), y: random(100) });
	for (const player of ["alice", "bob"]) {
		const presence = { ...position(), inventoryObjectId: pins[player].objectId };
		await town.call("zone.join", { playerId: player, position: presence });
	}
	const [swordNonce, shieldNonce] = [`trade-${random(1e6)}-sword`, `trade-${random(1e6)}-shield`];
	await alice.call("inventory.reserve", { assetId: "sword-1", to: "bob", nonce: swordNonce, ttlEpochs: 5 });
	await bob.call("inventory.reserve", { assetId: "shield-2", to: "alice", nonce: shieldNonce, ttlEpochs: 5 });
	await alice.call("inventory.announce", { nonce: swordNonce });
	// Bob's announcement is stuck in the network. Everything he sends after it overtakes it.
	const held = links["bob->alice"].inject("hold", "transfer.announce");
	// Bob will be dead before it gets through, so the call to him fails. The frame does not.
	const orphanedCall = assert.rejects(bob.call("inventory.announce", { nonce: shieldNonce }), /connection-lost/u);
	const { release } = await held;
	await audit(cluster, "trade reserved in town-square", audits);

	const crossing = links["town-square->dungeon"].inject("duplicate", "zone.arrive");
	for (const player of ["alice", "bob"]) {
		await town.call("zone.cross", { playerId: player, to: "dungeon", target: position() });
	}
	const arrivals = (await crossing).replies.map((reply) => reply.status).sort();
	assert.deepEqual(arrivals, ["accepted", "duplicate"]);
	await Promise.all([alice.call("inventory.seal"), bob.call("inventory.seal")]);
	await audit(cluster, "trade sealed, players crossed to dungeon", audits);

	// Bob commits the redemption and dies before Alice hears of it.
	const crash = links["alice->bob"].inject("crash-after-commit", "transfer.redeem");
	await assert.rejects(alice.call("inventory.deliver", { nonce: swordNonce }), /connection-lost/u);
	assert.deepEqual(
		(await crash).replies.map((reply) => reply.status),
		["redeemed"]
	);
	assert(!bob.alive);
	const onDisk = openSnapshot(cluster, "bob", bob.readDead(readInventorySnapshot));
	const swordKey = sagaTransferKey(pins.alice.objectId, swordNonce);
	assert.equal(onDisk.destination.redeemedByKey.get(swordKey)?.reservation.assetId, "sword-1");
	assert.deepEqual(
		onDisk.inventory.activeAssets.map((asset) => asset.assetId),
		["sword-1"]
	);
	const midCrash = await audit(cluster, "Bob dead after redeeming, Alice not finalized", audits);
	assert.equal(midCrash.alice.source.escrowedReservations.size, 1);

	await bob.respawn();
	const recovered = openSnapshot(cluster, "bob", await bob.call("inventory.inspect"));
	assert(recovered.destination.redeemedByKey.has(swordKey));
	assert(recovered.inventory.activeAssets.some((asset) => asset.assetId === "sword-1"));

	const swordRetry = links["alice->bob"].inject("duplicate", "transfer.redeem");
	const sword = await alice.call("inventory.deliver", { nonce: swordNonce });
	const swordReplies = (await swordRetry).replies.map((reply) => reply.status);
	assert.deepEqual([sword.status, sword.settled], ["duplicate", "finalized"]);
	assert.deepEqual(swordReplies, ["duplicate", "duplicate"]);

	const shieldDelivery = links["bob->alice"].inject("duplicate", "transfer.redeem");
	const shield = await bob.call("inventory.deliver", { nonce: shieldNonce });
	const shieldReplies = (await shieldDelivery).replies.map((reply) => reply.status).sort();
	assert.equal(shield.settled, "finalized");
	assert.deepEqual(shieldReplies, ["duplicate", "redeemed"]);
	await orphanedCall;
	assert.equal((await release()).status, "noted");
	const order = links["bob->alice"].log.map((entry) => entry.method);
	assert(order.indexOf("transfer.redeem") < order.indexOf("transfer.announce"), "announcement was not overtaken");

	return { arrivals, afterCrash: swordReplies, shield: shieldReplies, orderOnBobToAlice: order };
}

// --- Phase 2b: zone crossings that go stale or lose their reply --------------------------------------------------

async function zoneCrossingRecovery(cluster) {
	const { shards, links, pins, random } = cluster;
	const [town, dungeon] = [shards["town-square"], shards.dungeon];
	const position = () => ({ x: random(100), y: random(100) });
	const holding = async (shard) => [
		...ZoneWorldShard.restore((await shard.call("zone.snapshot")).bytes).playerPositions.keys(),
	];
	for (const player of ["carol", "dave"]) {
		const presence = { ...position(), inventoryObjectId: pins[player].objectId };
		await town.call("zone.join", { playerId: player, position: presence });
	}

	// Carol overtakes Dave, so his receipt is for a dungeon epoch that has passed. He crosses with a new one.
	const held = links["town-square->dungeon"].inject("hold", "zone.arrive");
	const daveCrosses = town.call("zone.cross", { playerId: "dave", to: "dungeon", target: position() });
	daveCrosses.catch(() => undefined);
	const { release } = await held;
	const overtaking = await town.call("zone.cross", { playerId: "carol", to: "dungeon", target: position() });
	assert.deepEqual(overtaking, { status: "accepted", attempts: 1 });
	const stale = await rejection(release());
	assert.equal(stale, "stale-receipt");
	const renewed = await daveCrosses;
	assert.deepEqual(renewed, { status: "accepted", attempts: 2 });

	// The town commits Carol's return and dies. The dungeon never hears of it, and dies as well.
	const back = links["dungeon->town-square"];
	const crash = back.inject("crash-after-commit", "zone.arrive");
	const cross = () => dungeon.call("zone.cross", { playerId: "carol", to: "town-square", target: position() });
	await assert.rejects(cross(), /connection-lost/u);
	assert.deepEqual(
		(await crash).replies.map((reply) => reply.status),
		["accepted"]
	);
	assert(!town.alive);
	const lost = back.lastFrame("zone.arrive");
	await dungeon.sigkill();
	await Promise.all([town.respawn(), dungeon.respawn()]);
	const duplicated = { town: await holding(town), dungeon: await holding(dungeon) };
	assert(duplicated.town.includes("carol") && duplicated.dungeon.includes("carol"), "the reply was not lost");

	// Only the receipt that was committed before it was sent can be recognized as the one that already arrived.
	const recovered = await cross();
	assert.deepEqual(recovered, { status: "duplicate", attempts: 1 });
	assert.deepEqual(back.lastFrame("zone.arrive"), lost, "the retry did not send the same receipt");
	assert.equal(back.log.filter((entry) => entry.method === "zone.arrive").length, 2);
	assert(!(await holding(dungeon)).includes("carol"));
	// The receipt is spent, so the next crossing gets one of its own.
	const again = await town.call("zone.cross", { playerId: "carol", to: "dungeon", target: position() });
	assert.deepEqual(again, { status: "accepted", attempts: 1 });
	return { stale, renewed, duplicated, recovered };
}

// --- Phase 3: partition, tombstone, crash, late certificate ---------------------------------------------------------

async function partitionAndTombstone(cluster, audits) {
	const { shards, links, pins, random } = cluster;
	const { carol, dave } = shards;
	const nonce = `gift-${random(1e6)}`;
	const reservation = await carol.call("inventory.reserve", { assetId: "relic-3", to: "dave", nonce, ttlEpochs: 2 });
	await carol.call("inventory.announce", { nonce });
	await carol.call("inventory.seal");
	setPartition(cluster, "carol", "dave", true);
	await assert.rejects(carol.call("inventory.deliver", { nonce }), /connection-lost/u);
	await assert.rejects(carol.call("inventory.reclaim", { nonce }), /connection-lost/u);

	// Expiry alone releases nothing.
	await carol.call("inventory.seal");
	const { source } = openSnapshot(cluster, "carol", await carol.call("inventory.inspect"));
	assert.deepEqual(
		sourceExpiredReservations(source).map((record) => record.reservationDigest),
		[reservation.reservationDigest]
	);
	const unilateral = await rejection(carol.call("transfer.abort", { nonce, attestation: null }));
	assert.equal(unilateral, "destination-non-redemption-required");

	assert.equal((await dave.call("inventory.attest", { from: "carol", nonce })).status, "attested");
	await dave.sigkill();
	const relicKey = sagaTransferKey(pins.carol.objectId, nonce);
	const onDisk = openSnapshot(cluster, "dave", dave.readDead(readInventorySnapshot));
	assert(onDisk.destination.nonRedemptionTombstones.has(relicKey));
	await audit(cluster, "Dave dead after attesting, partition open", audits);
	await dave.respawn();
	setPartition(cluster, "carol", "dave", false);

	const late = await rejection(carol.call("inventory.deliver", { nonce }));
	assert.match(late, /^tombstoned-non-redeemed;/u);
	const reclaimed = await carol.call("inventory.reclaim", { nonce });
	assert.equal(reclaimed.status, "aborted");
	// The certificate is still out there after Carol has the relic back.
	const link = links["carol->dave"];
	const replayed = decodeFrame(await link.replay("transfer.redeem", link.lastFrame("transfer.redeem"))).value;
	assert.match(await rejection(Promise.resolve(replayed)), /^tombstoned-non-redeemed;/u);
	return { unilateral, late, replayed: replayed.reason, reclaimed: reclaimed.status };
}

// --- Phase 4: archived redemption and rollback pinning ----------------------------------------------------------

async function archivedRedemption(cluster) {
	const { shards, random } = cluster;
	const { alice } = shards;
	const nonce = `archived-${random(1e6)}`;
	const record = await alice.call("inventory.reserve", { assetId: "shield-2", to: "carol", nonce, ttlEpochs: 8 });
	await alice.call("inventory.seal");
	const archive = await alice.call("inventory.archive", { nonce });
	assert.equal(archive.archivedEpoch, record.reserveEpoch);
	const generationId = `gen-${record.reserveEpoch}`;
	const release = () => alice.call("inventory.release", { generationId });
	const pinned = await release();
	assert.deepEqual(pinned, { result: "ROLLBACK_PINNED", openEpochs: [record.reserveEpoch] });

	await alice.sigkill();
	await alice.respawn();
	const pinnedAfterCrash = await release();
	assert.deepEqual(pinnedAfterCrash, pinned);

	const delivered = await alice.call("inventory.deliver", { nonce });
	assert.deepEqual(delivered, { status: "redeemed", mode: "archived", settled: "finalized" });
	const released = await release();
	assert.deepEqual(released, { result: "RELEASED", openEpochs: [] });
	const again = await release();
	assert.equal(again.result, "ROLLBACK_PINNED", "a generation is released once");
	return { ...archive, generationId, delivered, releases: [pinned.result, pinnedAfterCrash.result, released.result] };
}

// --- Phase 5: retired inventory authority -------------------------------------------------------------------------

async function retiredAuthority(cluster, audits) {
	const { shards, pins, random, aliceCreator } = cluster;
	const { alice, bob, dave } = shards;
	const crownIn = `crown-in-${random(1e6)}`;
	await dave.call("inventory.reserve", { assetId: "crown-4", to: "alice", nonce: crownIn, ttlEpochs: 5 });
	await dave.call("inventory.seal");
	assert.equal((await dave.call("inventory.deliver", { nonce: crownIn })).settled, "finalized");
	await alice.call("inventory.seal");
	const { effectiveEpoch } = await alice.call("inventory.rotate");
	const crownOut = `crown-out-${random(1e6)}`;
	await alice.call("inventory.reserve", { assetId: "crown-4", to: "bob", nonce: crownOut, ttlEpochs: 5 });
	const { signatures } = await alice.call("inventory.seal");
	assert.equal(signatures, 2);
	assert.equal((await alice.call("inventory.deliver", { nonce: crownOut })).status, "redeemed");
	await audit(cluster, "Alice handed over to the realm quorum", audits);

	// The retired key opens its own copy of Alice's inventory, in an epoch it no longer governs, holding Carol's relic.
	const forkEpoch = effectiveEpoch + 1 + random(3);
	const fork = new PlayerInventoryObject(
		"alice",
		aliceCreator.publicKey,
		[
			{
				assetId: "relic-3",
				kind: "unique-item",
				quantity: 1,
				ownerId: "alice",
				originObjectId: pins.alice.objectId,
				metadataDigest: "33".repeat(32),
			},
		],
		forkEpoch,
		pins.alice.genesisAuthority
	);
	assert.deepEqual(fork.pin, pins.alice);
	fork.reserve("relic-3", pins.bob, "forged-relic", 5);
	await fork.sealEpoch([signerKey(aliceCreator)]);
	const forgedCert = fork.mintTransferCert("forged-relic");

	// It also claims that Alice refused a transfer that Bob has in flight.
	const swordBack = `sword-back-${random(1e6)}`;
	const { reservation } = await bob.call("inventory.reserve", {
		assetId: "sword-1",
		to: "alice",
		nonce: swordBack,
		ttlEpochs: 5,
	});
	await bob.call("inventory.announce", { nonce: swordBack });
	await bob.call("inventory.seal");
	const forgedAttestation = mintDestinationNonRedemptionAttestation({
		reservation,
		dstEpoch: forkEpoch,
		dstAuthorityChain: { pin: pins.alice, handoffs: [] },
		signers: [signerKey(aliceCreator)],
	});
	const attack = async () => {
		const cert = await rejection(bob.call("transfer.redeem", { cert: forgedCert }));
		const attestation = await rejection(
			bob.call("transfer.abort", { nonce: swordBack, attestation: forgedAttestation })
		);
		assert.match(cert, /authority-handoff-superseded.*inventory: .*authority-handoff-superseded/u);
		assert.match(attestation, /authority-handoff-superseded/u);
		return { cert, attestation };
	};
	const live = await attack();
	await bob.sigkill();
	await bob.respawn();
	assert.deepEqual(await attack(), live);

	// The authority in force can refuse the same transfer, and then Bob does get his sword back.
	assert.equal((await alice.call("inventory.attest", { from: "bob", nonce: swordBack })).status, "attested");
	assert.equal((await bob.call("inventory.reclaim", { nonce: swordBack })).status, "aborted");
	return { effectiveEpoch, forkEpoch, rejections: live };
}

// --- Runner ---------------------------------------------------------------------------------------------------

/**
 * Runs all phases and returns the evidence. Rejects on the first violated expectation. Either way every child process
 * is dead, every proxy is closed and the temporary directory is gone when it settles.
 * @param options - Run options.
 * @param options.seed - Workload seed.
 * @param options.deadlineMs - Time after which the run is cancelled. Cleanup follows, so allow for some more.
 * @returns Evidence of each phase, all audits, fault counts and process accounting.
 */
export async function runTrackSCrossShardChaos({ seed = TRACK_S_DEFAULT_SEED, deadlineMs = TRACK_S_DEADLINE_MS } = {}) {
	const started = performance.now();
	const directory = mkdtempSync(join(tmpdir(), "track-s-chaos-"));
	const deadline = new AbortController();
	const stats = {
		children: [],
		links: {},
		cancellation: deadline.signal,
		sigkills: [],
		respawns: 0,
		droppedConnections: 0,
		duplicatedFrames: 0,
		delayedFrames: 0,
		lostReplies: 0,
	};
	const audits = [];
	/** @type {Record<string, any>} */
	const phases = {};
	// If this process exits without reaching `finally`, take the children along. SIGKILL of this process is covered by
	// the shards themselves, which exit when their stdin ends.
	const killAll = () => {
		stats.children.forEach((child) => child.kill("SIGKILL"));
		rmSync(directory, { recursive: true, force: true });
	};
	process.once("exit", killAll);
	/** Kills every shard and closes every proxy, which fails whatever still waits for either. */
	const tearDown = (reason) =>
		Promise.all([
			...stats.children.map(async (child) => {
				if (child.exitCode !== null || child.signalCode !== null) return;
				const exited = once(child, "exit");
				child.kill("SIGKILL");
				await exited;
			}),
			...Object.values(stats.links).map((link) => link.close(reason)),
		]);
	let cluster;
	const workload = async () => {
		cluster = await createCluster(directory, seed, stats);
		const shards = Object.values(cluster.shards);
		await Promise.all(shards.map((shard) => shard.start({ reopen: false })));
		assert.equal(new Set(stats.children.map((child) => child.pid)).size, shards.length);
		await audit(cluster, "genesis", audits);
		const holders = { ...audits[0].holders };
		const presence = {};
		// Every phase ends with an audit, which must find exactly the moves that the phase claims to have made.
		const run = async (name, phase, moves = {}) => {
			deadline.signal.throwIfAborted();
			const phaseStarted = performance.now();
			const evidence = await phase(cluster, audits);
			await audit(cluster, `after ${name}`, audits);
			assert.deepEqual(audits.at(-1).holders, Object.assign(holders, moves));
			assert.deepEqual(audits.at(-1).presence, presence);
			phases[name] = { ...evidence, durationMs: Math.round(performance.now() - phaseStarted) };
		};
		await run("guildRevocation", guildRevocation);
		Object.assign(presence, { alice: "dungeon", bob: "dungeon" });
		await run("tradeAcrossZones", tradeAcrossZones, { "sword-1": "bob", "shield-2": "alice" });
		Object.assign(presence, { carol: "dungeon", dave: "dungeon" });
		await run("zoneCrossingRecovery", zoneCrossingRecovery);
		await run("partitionAndTombstone", partitionAndTombstone);
		await run("archivedRedemption", archivedRedemption, { "shield-2": "carol" });
		await run("retiredAuthority", retiredAuthority, { "crown-4": "bob" });
		assert(shards.every((shard) => shard.alive));
	};
	const expired = Promise.withResolvers();
	const timer = setTimeout(() => {
		const reason = new Error(`Track S chaos run exceeded its deadline of ${deadlineMs} ms`);
		deadline.abort(reason);
		expired.reject(reason);
	}, deadlineMs);
	try {
		const running = workload();
		// After a cancellation the workload fails too, but nobody waits for it any more.
		running.catch(() => undefined);
		await Promise.race([running, expired.promise]);
	} finally {
		clearTimeout(timer);
		// Also after a failure: another branch of the workload may still be about to start a process.
		if (!deadline.signal.aborted) deadline.abort(new Error("Track S chaos run is over"));
		await tearDown(deadline.signal.reason);
		process.removeListener("exit", killAll);
		rmSync(directory, { recursive: true, force: true });
	}
	const { children, sigkills, links, cancellation: _cancellation, ...faults } = stats;
	return {
		seed,
		durationMs: Math.round(performance.now() - started),
		processes: {
			shards: Object.keys(cluster.shards).length,
			spawned: children.length,
			pids: children.map((child) => child.pid),
			orphans: children.filter((child) => isRunning(child.pid)).length,
		},
		openProxies: Object.values(links).filter((link) => link.server.listening).length,
		faults: { ...faults, sigkills },
		phases,
		audits,
		directory,
	};
}

function isRunning(pid) {
	try {
		process.kill(pid, 0);
		return true;
	} catch (error) {
		return error.code !== "ESRCH";
	}
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
	const seed = process.argv[2] === undefined ? TRACK_S_DEFAULT_SEED : Number(process.argv[2]);
	assert(Number.isSafeInteger(seed) && seed >= 0, "usage: track-s-cross-shard-chaos.mjs [seed]");
	runTrackSCrossShardChaos({ seed })
		.then((report) => process.stdout.write(`${JSON.stringify(report, null, "\t")}\n`))
		.catch((error) => {
			console.error(error);
			process.exitCode = 1;
		});
}
