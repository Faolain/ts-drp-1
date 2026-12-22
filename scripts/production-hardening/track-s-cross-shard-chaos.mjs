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

class ShardProcess {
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

	async start() {
		assert(!this.alive, `${this.name} is already running`);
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
		const launch = { ...this.launch, filename: this.filename, reopen: existsSync(this.filename) };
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
		await this.start();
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

/** One directed link. The sender only knows this proxy's port, so the receiver may die and return on another one. */
class FaultyLink {
	constructor(from, target, stats) {
		this.name = `${from}->${target.name}`;
		this.target = target;
		this.stats = stats;
		this.partitioned = false;
		this.faults = [];
		this.log = [];
		this.server = createServer((socket) => {
			socket.on("error", () => socket.destroy());
			this.#carry(socket).catch(() => socket.destroy());
		});
	}

	async open() {
		this.server.listen(0, "127.0.0.1");
		await once(this.server, "listening");
		this.port = this.server.address().port;
	}

	/** Applies `fault` to the next frame that carries `method`. Resolves with what happened. */
	inject(kind, method) {
		return new Promise((resolveFault) => this.faults.push({ kind, method, done: resolveFault }));
	}

	async #carry(socket) {
		if (this.partitioned) {
			this.stats.droppedConnections++;
			socket.destroy();
			return;
		}
		const frame = await readFrame(socket);
		const { method } = decodeFrame(frame);
		const index = this.faults.findIndex((fault) => fault.method === method);
		const [fault] = index === -1 ? [] : this.faults.splice(index, 1);
		if (fault?.kind === "hold") {
			const delivered = await new Promise((release) => {
				fault.done({ release: () => new Promise((resolveDelivery) => release(resolveDelivery)) });
			});
			this.stats.delayedFrames++;
			// The frame arrives even if its sender has died in the meantime.
			const reply = await this.replay(method, frame);
			socket.end(reply);
			delivered(decodeFrame(reply).value);
			return;
		}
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
		fault?.done({ replies: replies.map((reply) => decodeFrame(reply).value) });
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

	close() {
		return new Promise((resolveClose) => this.server.close(() => resolveClose()));
	}
}

// --- Cluster --------------------------------------------------------------------------------------------------

async function createCluster(directory, seed, stats) {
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
	const links = {};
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
			await link.open();
			links[link.name] = link;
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
 * Reads the committed state of every inventory and zone, and counts each asset in three independent ways: the
 * inventory library's own oracle, a direct count over the saga ledgers, and the I1-I4 checker for every transfer.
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
	audits.push({ label, counts, holders, presence, transfersChecked: transfers, assetsInZones: 0 });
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
 * is dead and the temporary directory is gone when it settles.
 * @param options - Workload seed.
 * @returns Evidence of each phase, all audits, fault counts and process accounting.
 */
export async function runTrackSCrossShardChaos({ seed = TRACK_S_DEFAULT_SEED } = {}) {
	const started = performance.now();
	const directory = mkdtempSync(join(tmpdir(), "track-s-chaos-"));
	const stats = {
		children: [],
		sigkills: [],
		respawns: 0,
		droppedConnections: 0,
		duplicatedFrames: 0,
		delayedFrames: 0,
		lostReplies: 0,
	};
	const audits = [];
	const phases = {};
	// If this process exits without reaching `finally`, take the children along. SIGKILL of this process is covered by
	// the shards themselves, which exit when their stdin ends.
	const killAll = () => {
		stats.children.forEach((child) => child.kill("SIGKILL"));
		rmSync(directory, { recursive: true, force: true });
	};
	process.once("exit", killAll);
	let cluster;
	try {
		cluster = await createCluster(directory, seed, stats);
		const shards = Object.values(cluster.shards);
		await Promise.all(shards.map((shard) => shard.start()));
		assert.equal(new Set(stats.children.map((child) => child.pid)).size, shards.length);
		await audit(cluster, "genesis", audits);
		const holders = { ...audits[0].holders };
		const presence = {};
		// Every phase ends with an audit, which must find exactly the moves that the phase claims to have made.
		const run = async (name, phase, moves = {}) => {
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
		await run("partitionAndTombstone", partitionAndTombstone);
		await run("archivedRedemption", archivedRedemption, { "shield-2": "carol" });
		await run("retiredAuthority", retiredAuthority, { "crown-4": "bob" });
		assert(shards.every((shard) => shard.alive));
	} finally {
		await Promise.all(
			stats.children.map(async (child) => {
				if (child.exitCode !== null || child.signalCode !== null) return;
				const exited = once(child, "exit");
				child.kill("SIGKILL");
				await exited;
			})
		);
		process.removeListener("exit", killAll);
		await Promise.all(Object.values(cluster?.links ?? {}).map((link) => link.close()));
		rmSync(directory, { recursive: true, force: true });
	}
	const { children, sigkills, ...faults } = stats;
	return {
		seed,
		durationMs: Math.round(performance.now() - started),
		processes: {
			shards: Object.keys(cluster.shards).length,
			spawned: children.length,
			pids: children.map((child) => child.pid),
			orphans: children.filter((child) => isRunning(child.pid)).length,
		},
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
