import { ed25519 } from "@noble/curves/ed25519.js";
import { decodeCanonical, encodeCanonical, hashDomain } from "@ts-drp/canonical";
import {
	buildMerkleTree,
	CompactMerkleAccumulator,
	deriveClosedEpochArchiveAppend,
	EMPTY_MERKLE_ROOT,
	inclusionProof,
} from "@ts-drp/compaction";
import type { SnapshotChunkProtocolPort } from "@ts-drp/network/snapshot-transfer";
import { releaseRollbackGeneration, rollbackPolicyDigest } from "@ts-drp/node/v3-room";
import { once } from "node:events";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { closeFixtures } from "./fixtures/track-m/room-retention-fixture.js";
import { gridRoom } from "./fixtures/track-s/first-lull-reopen.js";
import {
	advanceChannelGuildCert,
	type ArchivedEpochTransfer,
	type ArchiveEpochAndUpgradeInput,
	archiveEpochAndUpgradeTransferCert,
	type AuthorityChain,
	type AuthoritySet,
	buildEpochOpMerkleTree,
	bytesToHex,
	checkConservationInvariants,
	computeTransferCutDigest,
	createDelegatedChannelState,
	createDestinationSagaShard,
	createObjectTrustPin,
	createSourceSagaShard,
	destinationRedeemTransferCert,
	destinationRedeemVerifiedCert,
	type DestinationSagaShardState,
	encodeSealedEpochAnchor,
	encodeTransferCert,
	encodeTransferOpLeaf,
	mintAuthorityHandoffLink,
	mintEpochSealFromRoomClose,
	mintGuildCertFromRoomClose,
	mintLiveTransferCert,
	readClosedRoomEpoch,
	type SagaHistoryEvent,
	sagaTransferKey,
	type SignerKeyMaterial,
	sourceReserveAsset,
	type SourceSagaShardState,
	sourceSealEpoch,
	type TransferCert,
	verifyEpochSealCert,
	verifyGuildStateCert,
	verifyTransferCert,
} from "../packages/sharding/src/index.js";
import {
	createSqliteOpenReserveTracker,
	createSqliteRollbackMaintenance,
	type OpenReserveCensus,
	withSqliteOpenReserveEpochs,
} from "../packages/storage-node/src/internal/archive-release.js";
import {
	auditDestinationLedgers,
	createCluster,
	FaultyLink,
	runTrackSCrossShardChaos,
	ShardProcess,
	TRACK_S_ASSETS,
	TRACK_S_DEADLINE_MS,
	TRACK_S_DEFAULT_SEED,
} from "../scripts/production-hardening/track-s-cross-shard-chaos.mjs";
import { request } from "../scripts/production-hardening/track-s-cross-shard-worker.mjs";

const EMPTY_ROOT = bytesToHex(EMPTY_MERKLE_ROOT);
const SOURCE = "inventory:source";
const DESTINATION = "inventory:destination";
const digest = (label: string): string => bytesToHex(hashDomain("ts-drp/track-s-test/v1", Buffer.from(label)));

function governance(...ids: string[]): { authority: AuthoritySet; signers: SignerKeyMaterial[] } {
	const signers = ids.map((signerId) => ({
		signerId,
		secretKey: hashDomain("ts-drp/track-s-test-key/v1", Buffer.from(signerId)),
	}));
	return {
		signers,
		authority: {
			profile: ids.length === 1 ? "creator-certified" : "bft-quorum",
			quorum: ids.length === 1 ? 1 : 2,
			signers: signers.map(({ signerId, secretKey }) => ({
				id: signerId,
				publicKey: ed25519.getPublicKey(secretKey),
			})),
		},
	};
}

const CREATOR = governance("creator");
const REALM = governance("realm-1", "realm-2", "realm-3");
const chainOf = (objectId: string, authority = REALM.authority): AuthorityChain => ({
	pin: createObjectTrustPin({ objectId, genesisAuthority: authority }),
	handoffs: [],
});

function must<Value>(value: Value | undefined): Value {
	if (value === undefined) throw new Error("missing test value");
	return value;
}

const ANCHOR_DOMAIN = "ts-drp/epoch-anchor/v3";
const CUT_DOMAIN = "ts-drp/hard-epoch-cut/v3";
const digestOf = (domain: string, bytes: Uint8Array): string => bytesToHex(hashDomain(domain, bytes));
const recordOf = (bytes: Uint8Array): Record<string, unknown> => ({ ...(decodeCanonical(bytes) as object) });

interface SealedEpochOptions {
	readonly epoch?: number;
	readonly authorityChain?: AuthorityChain;
	readonly signers?: readonly SignerKeyMaterial[];
	/** Archive the seal commits to. The epoch is anchored on top of `presented`, which is the same unless given. */
	readonly archived?: ArchivedEpochTransfer;
	readonly presented?: ArchivedEpochTransfer;
}

/** Two reserves sealed in one epoch of one inventory, and what the bridge needs to archive that epoch. */
async function sealedEpoch({
	epoch = 0,
	authorityChain = chainOf(SOURCE),
	signers = REALM.signers.slice(0, 2),
	archived,
	presented = archived,
}: SealedEpochOptions = {}): Promise<{ input: ArchiveEpochAndUpgradeInput; liveCert: TransferCert }> {
	const aclDigest = digest("acl");
	const reserves = ["sword", "shield"].map((assetId) => ({
		srcObjectId: SOURCE,
		epoch,
		opRef: `reserve-${assetId}`,
		reservation: {
			assetId,
			srcObjectId: SOURCE,
			dstObjectId: DESTINATION,
			owner: "alice",
			recipient: "bob",
			nonce: `nonce-${epoch}-${assetId}`,
			ttlEpochs: 4,
		},
	}));
	const transferRecords = reserves.map(encodeTransferOpLeaf);
	const ops = await buildEpochOpMerkleTree(transferRecords);
	const sealCert = mintEpochSealFromRoomClose({
		objectId: SOURCE,
		epoch,
		cutDigest: computeTransferCutDigest(SOURCE, epoch, ops.rootHex, aclDigest, ops.tree.size),
		aclDigest,
		archiveIndexRoot: archived?.archiveIndexRoot ?? EMPTY_ROOT,
		archiveIndexSize: archived?.archiveIndexSize ?? 0,
		authorityChain,
		signers,
	});
	const liveCert = mintLiveTransferCert({
		...must(reserves[0]),
		sealCert,
		authorityChain,
		opMerkleRoot: ops.rootHex,
		opInclusionProof: ops.getInclusionProof(0),
	});
	const derived = encodeSealedEpochAnchor({ sealCert, opMerkleRoot: ops.rootHex, pin: authorityChain.pin });
	const history = presented && CompactMerkleAccumulator.fromSnapshot(presented.historySnapshot);
	const anchor =
		presented === undefined || history === undefined
			? derived
			: encodeCanonical({
					...recordOf(derived),
					archiveIndexRoot: presented.archiveIndexRoot,
					historyRoot: bytesToHex(history.root()),
					historySize: history.size,
					previousAnchor: presented.closedArchive.sourceAnchorDigest,
				});
	return {
		liveCert,
		input: {
			liveCert,
			exactCanonicalEpochAnchorPreimageBytes: anchor,
			transferRecords,
			successor: { epoch: epoch + 1, cutDigest: digest("next cut"), aclDigest },
			authorityChain,
			signers,
			...(presented === undefined
				? {}
				: {
						trustedAnchorDigest: digestOf(ANCHOR_DOMAIN, anchor),
						previousHistorySnapshot: presented.historySnapshot,
						previousIndexEntries: presented.indexEntries,
					}),
		},
	};
}

describe("Track S cross-shard chaos (real processes, sockets, SQLite files and SIGKILL)", () => {
	// A run takes 8 to 10 seconds of CPU over 16 process starts. The limit leaves room for an overloaded machine, and
	// for the run's own deadline to pass and clean up first.
	it("conserves every asset through revocation, crashes, partition, archival and authority rotation", async () => {
		const report = await runTrackSCrossShardChaos();

		expect(report.seed).toBe(TRACK_S_DEFAULT_SEED);
		expect(report.processes).toMatchObject({ shards: 9, spawned: 16, orphans: 0 });
		expect(report.openProxies).toBe(0);
		expect(new Set(report.processes.pids).size).toBe(16);
		expect(report.processes.pids).not.toContain(process.pid);
		expect(existsSync(report.directory)).toBe(false);
		expect(report.faults).toEqual({
			respawns: 7,
			droppedConnections: 2,
			duplicatedFrames: 4,
			delayedFrames: 2,
			lostReplies: 2,
			sigkills: ["raid", "bob", "town-square", "dungeon", "dave", "alice", "bob"],
		});

		const {
			guildRevocation,
			tradeAcrossZones,
			zoneCrossingRecovery,
			partitionAndTombstone,
			archivedRedemption,
			retiredAuthority,
		} = report.phases;
		expect(Object.keys(guildRevocation.rejections)).toHaveLength(4);
		for (const reasons of Object.values(guildRevocation.rejections)) {
			expect(reasons).toEqual(["author-revoked-or-unauthorized", "stale-guild-epoch", "guild-authority-superseded"]);
		}
		expect(tradeAcrossZones.afterCrash).toEqual(["duplicate", "duplicate"]);
		expect(zoneCrossingRecovery).toMatchObject({
			stale: "stale-receipt",
			renewed: { status: "accepted", attempts: 2 },
			duplicated: { town: ["carol"], dungeon: expect.arrayContaining(["carol"]) },
			recovered: { status: "duplicate", attempts: 1 },
		});
		expect(partitionAndTombstone).toMatchObject({
			unilateral: "destination-non-redemption-required",
			late: expect.stringMatching(/^tombstoned-non-redeemed;/u),
			replayed: expect.stringMatching(/^tombstoned-non-redeemed;/u),
			reclaimed: "aborted",
		});
		expect(archivedRedemption.delivered).toEqual({ status: "redeemed", mode: "archived", settled: "finalized" });
		expect(archivedRedemption.releases).toEqual(["ROLLBACK_PINNED", "ROLLBACK_PINNED", "RELEASED"]);
		expect(retiredAuthority.rejections).toEqual({
			cert: expect.stringContaining("authority-handoff-superseded"),
			attestation: expect.stringContaining("authority-handoff-superseded"),
		});

		const labels = report.audits.map((audit) => audit.label);
		expect(labels).toEqual(
			expect.arrayContaining(["genesis", ...Object.keys(report.phases).map((phase) => `after ${phase}`)])
		);
		const once = Object.fromEntries(Object.values(TRACK_S_ASSETS).map((asset) => [asset, 1]));
		for (const audit of report.audits) {
			expect(audit.counts, audit.label).toEqual(once);
			expect(audit.assetsInZones, audit.label).toBe(0);
		}
		expect(report.audits.at(-1)).toMatchObject({
			holders: { "sword-1": "bob", "shield-2": "carol", "relic-3": "carol", "crown-4": "bob" },
			presence: { alice: "dungeon", bob: "dungeon", carol: "dungeon", dave: "dungeon" },
			// Four transfers arrived and one asset travelled twice; Dave and Alice each refused one.
			ledgerEntries: { owned: 5, redeemed: 5, tombstones: 2 },
		});
	}, 180_000);
});

describe("Track S chaos harness", () => {
	const directories: string[] = [];
	const cleanups: (() => Promise<unknown>)[] = [];
	afterEach(async () => {
		vi.restoreAllMocks();
		for (const cleanup of cleanups.splice(0)) await cleanup();
		for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true });
	});
	const temporaryDirectory = (): string => {
		const directory = mkdtempSync(join(tmpdir(), "track-s-harness-"));
		directories.push(directory);
		return directory;
	};
	type Stats = ConstructorParameters<typeof FaultyLink>[2];
	const newStats = (): Stats => ({
		children: [],
		links: {},
		sigkills: [],
		respawns: 0,
		droppedConnections: 0,
		duplicatedFrames: 0,
		delayedFrames: 0,
		lostReplies: 0,
	});
	const dead = (child: { exitCode: number | null; signalCode: string | null }): boolean =>
		child.exitCode !== null || child.signalCode !== null;

	describe("fault promises", () => {
		/** A proxy in front of a server that answers with the frame it got, or not at all. */
		async function proxied(
			answers: boolean,
			timeouts?: ConstructorParameters<typeof FaultyLink>[3]
		): Promise<{ link: FaultyLink; closeServer(): Promise<unknown> }> {
			const server = createServer((socket) => {
				socket.on("error", () => undefined);
				socket.on("data", (bytes) => void (answers ? socket.end(bytes) : socket.destroy()));
			});
			server.listen(0, "127.0.0.1");
			await once(server, "listening");
			const { port } = server.address() as { port: number };
			const target = { name: "receiver", port } as unknown as ShardProcess;
			const link = new FaultyLink("sender", target, newStats(), timeouts);
			await link.open();
			const closeServer = (): Promise<unknown> => new Promise((resolve) => server.close(resolve));
			cleanups.push(() => link.close(), closeServer);
			return { link, closeServer };
		}
		const send = (link: FaultyLink): Promise<unknown> =>
			request(link.port, "ping").catch((error: Error) => error.message);

		it("time out when their frame never comes, and do not hit a later one", async () => {
			const { link } = await proxied(true, { faultTimeoutMs: 20 });
			for (const kind of ["hold", "duplicate", "crash-after-commit"]) {
				await expect(link.inject(kind, "ping")).rejects.toThrow(`${kind} of ping timed out`);
			}
			expect(link.faults).toEqual([]);
			await send(link);
			expect(link.log).toHaveLength(1);
		});

		it("time out when a held frame is never released", async () => {
			const { link } = await proxied(true, { holdTimeoutMs: 50 });
			const held = link.inject("hold", "ping");
			const sent = send(link);
			const { release } = (await held) as { release(): Promise<unknown> };
			expect(await sent).toBe("connection-lost");
			await expect(release()).rejects.toThrow("held ping timed out");
			expect(link.log).toEqual([]);
			expect(link.pending.size).toBe(0);
		});

		it("are rejected when the delivery fails", async () => {
			const { link } = await proxied(false);
			const duplicate = link.inject("duplicate", "ping");
			expect(await send(link)).toBe("connection-lost");
			await expect(duplicate).rejects.toThrow("connection-lost");
			const held = link.inject("hold", "ping");
			void send(link);
			const { release } = (await held) as { release(): Promise<unknown> };
			await expect(release()).rejects.toThrow("connection-lost");
		});

		it("are rejected when the proxy closes, which does not wait for open connections", async () => {
			const { link } = await proxied(true);
			const held = link.inject("hold", "ping");
			const unused = link.inject("duplicate", "other");
			const sent = send(link);
			const { release } = (await held) as { release(): Promise<unknown> };
			await link.close(new Error("run is over"));
			expect(await sent).toBe("connection-lost");
			await expect(unused).rejects.toThrow("run is over");
			await expect(release()).rejects.toThrow("run is over");
			await expect(link.inject("hold", "ping")).rejects.toThrow("is closed");
			expect([link.server.listening, link.sockets.size, link.pending.size]).toEqual([false, 0, 0]);
		});
	});

	it("cancels a run that hangs, and leaves no process, proxy or file behind", async () => {
		expect(TRACK_S_DEADLINE_MS).toBeLessThan(180_000);
		const shards = new Set<ShardProcess>();
		const links = new Set<FaultyLink>();
		const start = ShardProcess.prototype.start;
		vi.spyOn(ShardProcess.prototype, "start").mockImplementation(function (this: ShardProcess, options) {
			shards.add(this);
			return start.call(this, options);
		});
		const open = FaultyLink.prototype.open;
		vi.spyOn(FaultyLink.prototype, "open").mockImplementation(function (this: FaultyLink) {
			links.add(this);
			return open.call(this);
		});
		// The first fault never reports back, so the run can only end by its deadline.
		vi.spyOn(FaultyLink.prototype, "inject").mockReturnValue(new Promise(() => undefined));
		await expect(runTrackSCrossShardChaos({ deadlineMs: 5_000 })).rejects.toThrow("exceeded its deadline of 5000 ms");
		expect(links.size).toBeGreaterThan(0);
		for (const link of links) expect([link.server.listening, link.sockets.size]).toEqual([false, 0]);
		const children = [...shards].flatMap((shard) => shard.stats.children);
		expect(children.every(dead)).toBe(true);
		for (const shard of shards) expect(existsSync(shard.filename)).toBe(false);
	}, 60_000);

	it("closes the proxies that did open when the cluster cannot be completed", async () => {
		const opened: FaultyLink[] = [];
		const open = FaultyLink.prototype.open;
		vi.spyOn(FaultyLink.prototype, "open").mockImplementation(async function (this: FaultyLink) {
			await open.call(this);
			opened.push(this);
			if (opened.length === 5) throw new Error("no more ports");
		});
		const start = vi.spyOn(ShardProcess.prototype, "start");
		await expect(runTrackSCrossShardChaos()).rejects.toThrow("no more ports");
		expect(opened).toHaveLength(5);
		expect(opened.map((link) => link.server.listening)).toEqual([false, false, false, false, false]);
		expect(start).not.toHaveBeenCalled();

		// Registered before it opens: the caller of `createCluster` can close all five, the failed one included.
		opened.length = 0;
		const stats = newStats();
		await expect(createCluster(temporaryDirectory(), TRACK_S_DEFAULT_SEED, stats)).rejects.toThrow("no more ports");
		for (const link of opened) cleanups.push(() => link.close());
		expect(Object.values(stats.links)).toEqual(opened);
	});

	it("never lets a respawned shard start over on an empty database", async () => {
		const stats = newStats();
		const signer = must(CREATOR.signers[0]);
		const launch = { role: "zone", routes: {}, config: { zoneObjectId: "zone:test", zoneSigner: signer } };
		const zone = new ShardProcess("zone", temporaryDirectory(), launch, stats);
		cleanups.push(async () => {
			if (zone.alive) await zone.sigkill();
		});
		await expect(zone.start({} as { reopen: boolean })).rejects.toThrow("reopen must be explicit");
		await zone.start({ reopen: false });
		const inventoryObjectId = `player-inventory:${"0".repeat(32)}`;
		await zone.call("zone.join", { playerId: "alice", position: { x: 1, y: 2, inventoryObjectId } });
		const before = await zone.call("zone.snapshot");
		await zone.sigkill();
		await expect(zone.start({ reopen: false })).rejects.toThrow("unexpected database presence");
		await zone.respawn();
		expect(await zone.call("zone.snapshot")).toEqual(before);
		await zone.sigkill();
		for (const suffix of ["", "-wal", "-shm"]) rmSync(`${zone.filename}${suffix}`, { force: true });
		await expect(zone.respawn()).rejects.toThrow("unexpected database presence");
		expect(stats.children).toHaveLength(2);
		expect(stats.children.every(dead)).toBe(true);
		expect(existsSync(zone.filename)).toBe(false);
	}, 60_000);
});

describe("global audit of destination ledgers", () => {
	type States = Record<
		string,
		{ source: SourceSagaShardState; destination: DestinationSagaShardState; effects: SagaHistoryEvent[] }
	>;
	const objectIdOf = (player: string): string => `inventory:${player}`;

	/** Alice's sword has reached Bob, and she has not finalized yet. */
	function traded(): States {
		const states: States = Object.fromEntries(
			Object.entries(TRACK_S_ASSETS).map(([player, asset]) => {
				const objectId = objectIdOf(player);
				const source = createSourceSagaShard({ objectId, assets: [[asset, player]] });
				return [player, { source, destination: createDestinationSagaShard({ objectId }), effects: [] }];
			})
		);
		const [alice, bob] = [must(states.alice), must(states.bob)];
		const reservation = {
			assetId: "sword-1",
			srcObjectId: objectIdOf("alice"),
			dstObjectId: objectIdOf("bob"),
			owner: "alice",
			recipient: "bob",
			nonce: "n-1",
			ttlEpochs: 3,
		};
		const reserved = sourceReserveAsset(alice.source, reservation, "op:1");
		if (!reserved.ok) throw new Error(reserved.reason);
		sourceSealEpoch(alice.source);
		const authority = {
			objectId: objectIdOf("alice"),
			authorityEpoch: 0,
			authorityDigest: digest("authority"),
			handoffCount: 0,
		};
		const redeemed = destinationRedeemVerifiedCert(bob.destination, {
			reservation,
			reservationDigest: reserved.record.reservationDigest,
			srcEpoch: 0,
			verifiedSourceAuthority: { ...authority, authority: CREATOR.authority },
		});
		expect(redeemed).toEqual({ status: "redeemed" });
		bob.source.activeAssets.set("sword-1", "bob");
		const effect = { assetId: "sword-1", srcObjectId: objectIdOf("alice"), nonce: "n-1" };
		alice.effects.push({ kind: "reserved", ...effect });
		bob.effects.push({ kind: "redeemed", ...effect });
		return states;
	}
	const key = sagaTransferKey(objectIdOf("alice"), "n-1");

	it("explains a lawful trade", () => {
		expect(auditDestinationLedgers(traded())).toEqual({ owned: 1, redeemed: 1, tombstones: 0 });
	});

	it.each<[string, (states: States) => void, RegExp]>([
		[
			"a phantom asset",
			(s): unknown => must(s.carol).destination.ownedAssets.set("excalibur", "carol"),
			/carol owns the phantom asset excalibur/u,
		],
		[
			"a second copy of a real asset",
			(s): unknown => must(s.carol).destination.ownedAssets.set("sword-1", "carol"),
			/carol owns sword-1, which no transfer brought/u,
		],
		[
			"a spendable copy of a real asset",
			(s): unknown => must(s.dave).source.activeAssets.set("relic-3", "dave"),
			/dave can spend relic-3 without a lawful origin/u,
		],
		[
			"an arrived asset that vanished",
			(s): unknown => must(s.bob).source.activeAssets.delete("sword-1"),
			/sword-1 reached bob and vanished/u,
		],
		[
			"an asset held for someone else",
			(s): unknown => must(s.bob).destination.ownedAssets.set("sword-1", "carol"),
			/bob holds sword-1 for carol/u,
		],
		[
			"a redemption nobody reserved",
			(s): unknown => {
				const entry = must(must(s.bob).destination.redeemedByKey.get(key));
				return must(s.dave).destination.redeemedByKey.set(sagaTransferKey(objectIdOf("carol"), "n-9"), entry);
			},
			/dave: inventory:carol\/n-9 has no reservation at its source/u,
		],
		[
			"one transfer redeemed at two places",
			(s): unknown => {
				const entry = must(must(s.bob).destination.redeemedByKey.get(key));
				return must(s.dave).destination.redeemedByKey.set(key, entry);
			},
			/dave: inventory:alice\/n-1 was sent elsewhere/u,
		],
		[
			"a tombstone nobody asked for",
			(s): unknown =>
				must(s.dave).destination.nonRedemptionTombstones.set(sagaTransferKey(objectIdOf("carol"), "n-9"), {
					reservationDigest: digest("nothing"),
					tombstonedAtEpoch: 0,
				}),
			/dave: inventory:carol\/n-9 has no reservation at its source/u,
		],
		[
			"a transfer both redeemed and refused",
			(s): unknown => {
				const { destination } = must(s.bob);
				const { reservationDigest } = must(destination.redeemedByKey.get(key));
				return destination.nonRedemptionTombstones.set(key, { reservationDigest, tombstonedAtEpoch: 0 });
			},
			/is both redeemed and refused/u,
		],
		["a redemption without its effect", (s): unknown => must(s.bob).effects.pop(), /bob: redeemed/u],
	])("flags %s", (_name, corrupt, reason) => {
		const states = traded();
		corrupt(states);
		expect(() => auditDestinationLedgers(states)).toThrow(reason);
	});

	it("sees what the per-transfer checker cannot", () => {
		const states = traded();
		must(states.carol).destination.ownedAssets.set("sword-1", "carol");
		const [alice, bob] = [must(states.alice), must(states.bob)];
		const check = checkConservationInvariants({
			assetId: "sword-1",
			sourceState: alice.source,
			destinationState: bob.destination,
			historyLog: [...alice.effects, ...bob.effects],
		});
		expect(check).toEqual({ ok: true });
		expect(() => auditDestinationLedgers(states)).toThrow("no transfer brought");
	});
});

describe("SQLite open-reserve register and rollback pinning", () => {
	const RESERVE = digest("reserve");
	let directory: string;
	let db: DatabaseSync;
	let archived: ArchivedEpochTransfer;

	beforeEach(async () => {
		directory = mkdtempSync(join(tmpdir(), "track-s-open-reserves-"));
		db = new DatabaseSync(join(directory, "shard.sqlite"));
		db.exec("PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL");
		archived = await archiveEpochAndUpgradeTransferCert((await sealedEpoch()).input);
	});
	afterEach(() => {
		db.close();
		rmSync(directory, { recursive: true, force: true });
	});

	const census: OpenReserveCensus = () => ({
		availabilityPolicyDigest: rollbackPolicyDigest(0),
		headRevision: 1,
		policyRevision: 1,
		storageRevision: 1,
		generationRevision: 1,
		headEpoch: 4,
		epoch: 0,
		certified: true,
		usableRollbackIds: ["gen-0", "gen-1", "gen-2"],
		manifest: {
			objectId: SOURCE,
			epoch: 1,
			archiveRootDigest: archived.archiveIndexRoot,
			archiveIndexSize: archived.archiveIndexSize,
			lastArchivedOrdinal: archived.archiveSegment.endOrdinal,
			revision: 1,
		},
		fromEpoch: 0,
		minMirrorReceipts: 0,
		receiptTtlMs: 60_000,
		mirrors: new Map(),
	});

	/** The production release gate over the archive that the bridge produced. */
	async function release(
		wrapped: Parameters<typeof createSqliteRollbackMaintenance>[2] = withSqliteOpenReserveEpochs(db, census),
		duringChallenge: () => void = () => undefined
	): Promise<string> {
		const tree = await buildMerkleTree(archived.indexEntries);
		return releaseRollbackGeneration(
			{
				limits: archived.limits,
				current: () => ({ objectId: SOURCE, root: archived.archiveIndexRoot, epoch: 4 }),
				local: {
					getManifest: () => Promise.resolve(census(db, "gen-0").manifest),
					getSegment: ({ leafIndex }) => {
						duringChallenge();
						const segment = must(archived.segments[leafIndex]);
						return Promise.resolve({
							status: "ok",
							leafIndex,
							segmentDigest: segment.segmentDigest,
							exactCanonicalEntryBytes: segment.exactCanonicalIndexEntryBytes,
							merkleProof: inclusionProof(tree, leafIndex),
							exactCanonicalDescriptorBytes: segment.exactCanonicalDescriptorBytes,
							chunks: new Map(segment.chunks.map((chunk) => [chunk.digest, chunk.bytes])),
							transferredBytes:
								segment.exactCanonicalIndexEntryBytes.length +
								segment.exactCanonicalDescriptorBytes.length +
								segment.chunks.reduce((sum, chunk) => sum + chunk.bytes.length, 0),
						});
					},
				},
			},
			{ maintenance: createSqliteRollbackMaintenance(db, 0, wrapped), generationId: "gen-0", receipts: [] }
		);
	}

	it.each([0, 1])(
		"pins while a reserve of epoch %i is open, across a reopen, until it is reconciled",
		async (epoch) => {
			createSqliteOpenReserveTracker(db).recordOpenReserve(SOURCE, RESERVE, epoch);
			expect(await release()).toBe("ROLLBACK_PINNED");
			db.close();
			db = new DatabaseSync(join(directory, "shard.sqlite"));
			expect(await release()).toBe("ROLLBACK_PINNED");
			expect(createSqliteOpenReserveTracker(db).reconcileReserve(SOURCE, RESERVE)).toBe(true);
			expect(await release()).toBe("RELEASED");
			expect(await release()).toBe("ROLLBACK_PINNED"); // released once only
		}
	);

	it("is what pins: the same open reserve goes unnoticed without the wrapper", async () => {
		createSqliteOpenReserveTracker(db).recordOpenReserve(SOURCE, RESERVE, 0);
		const unwrapped = (): ReturnType<ReturnType<typeof withSqliteOpenReserveEpochs>> => ({
			...census(db, "gen-0"),
			unreconciledReserveEpochs: [],
		});
		expect(await release(unwrapped)).toBe("RELEASED");
	});

	it("ignores reserves outside the archived range and those of other objects", async () => {
		const tracker = createSqliteOpenReserveTracker(db);
		tracker.recordOpenReserve(SOURCE, RESERVE, 2);
		tracker.recordOpenReserve(DESTINATION, RESERVE, 0);
		expect(await release()).toBe("RELEASED");
	});

	it("keeps the epochs a census reports itself, and stays pinned on a malformed report", async () => {
		const reporting = (epochs: unknown): Promise<string> =>
			release(
				withSqliteOpenReserveEpochs(db, () => ({
					...census(db, "gen-0"),
					unreconciledReserveEpochs: epochs as number[],
				}))
			);
		expect(await reporting([1])).toBe("ROLLBACK_PINNED");
		for (const malformed of [{}, "", 0, false, null, [null], [undefined], [-1], [0.5], [Number.NaN], ["0"], [5, "5"]]) {
			expect(await reporting(malformed), JSON.stringify(malformed)).toBe("ROLLBACK_PINNED");
		}
		expect(await reporting([])).toBe("RELEASED");
	});

	it.each([[undefined], [null]])("takes a report of %s for none only if it was left out", async (epochs) => {
		const wrapped = withSqliteOpenReserveEpochs(db, () => ({
			...census(db, "gen-0"),
			unreconciledReserveEpochs: epochs as unknown as number[],
		}));
		expect(wrapped(db, "gen-0").unreconciledReserveEpochs).toEqual(epochs === undefined ? [] : null);
		expect(await release(wrapped)).toBe(epochs === undefined ? "RELEASED" : "ROLLBACK_PINNED");
	});

	it("sees a reserve registered after the first census, and admits no writer during the last", async () => {
		const other = new DatabaseSync(join(directory, "shard.sqlite"), { timeout: 0 });
		try {
			const tracker = createSqliteOpenReserveTracker(other);
			const late = await release(undefined, () => tracker.recordOpenReserve(SOURCE, RESERVE, 0));
			expect(late).toBe("ROLLBACK_PINNED");
			tracker.reconcileReserve(SOURCE, RESERVE);

			const attempts: string[] = [];
			const racing = withSqliteOpenReserveEpochs(db, () => {
				try {
					tracker.recordOpenReserve(SOURCE, digest(`racer ${attempts.length}`), 9);
					attempts.push("written");
				} catch (error) {
					attempts.push((error as Error).message);
				}
				return census(db, "gen-0");
			});
			expect(await release(racing)).toBe("RELEASED");
			expect(attempts).toEqual(["written", "database is locked"]);
		} finally {
			other.close();
		}
	});

	it("registers idempotently, rejects a conflicting epoch, and rolls back with its transaction", () => {
		const tracker = createSqliteOpenReserveTracker(db);
		tracker.recordOpenReserve(SOURCE, RESERVE, 3);
		tracker.recordOpenReserve(SOURCE, RESERVE, 3);
		expect(() => tracker.recordOpenReserve(SOURCE, RESERVE, 4)).toThrow("already registered in another epoch");
		tracker.recordOpenReserve(SOURCE, digest("second"), 3);
		tracker.recordOpenReserve(SOURCE, digest("third"), 1);
		expect(tracker.listUnreconciledReserveEpochs(SOURCE)).toEqual([1, 3]);
		db.exec("BEGIN IMMEDIATE");
		tracker.reconcileReserve(SOURCE, digest("third"));
		db.exec("ROLLBACK");
		expect(tracker.listUnreconciledReserveEpochs(SOURCE)).toEqual([1, 3]);
		expect(tracker.reconcileReserve(SOURCE, digest("unknown"))).toBe(false);
		for (const epoch of [-1, 0.5, Number.NaN])
			expect(() => tracker.recordOpenReserve(SOURCE, digest("bad"), epoch)).toThrow("invalid reserveEpoch");
		expect(() => tracker.recordOpenReserve(SOURCE, "bad", 0)).toThrow("invalid reservationDigest");
	});

	it("refuses a census on a connection other than its own", () => {
		const other = new DatabaseSync(":memory:");
		try {
			expect(() => withSqliteOpenReserveEpochs(db, census)(other, "gen-0")).toThrow("another connection");
		} finally {
			other.close();
		}
	});
});

describe("live-room bridge", () => {
	afterEach(async () => {
		expect(await closeFixtures()).toEqual([]);
	});

	it("turns a real V3 room close into a guild certificate that a delegated channel accepts", async () => {
		const fixture = await gridRoom("sqlite", "track-s-bridge");
		const { room, networkNode } = await fixture.open(0);
		// Exporting a successor starts to serve it. Nobody is connected here to fetch it.
		const idlePort: SnapshotChunkProtocolPort = {
			localPeerId: must(fixture.roster[0]).peerId,
			connectedPeers: () => [],
			serve: () => () => undefined,
			open: () => Promise.reject(new Error("no peer is connected")),
			close: () => Promise.resolve(),
		};
		Reflect.set(networkNode, "createSnapshotChunkProtocolHost", () => idlePort);
		await room.issue({ action: "placeBlock", id: "block", kind: "stone", x: 1, y: 1 });
		expect(await room.sealEpoch()).toMatchObject({ ok: true });
		await room.adoptCreatorSuccessor();
		const offer = await room.exportCreatorSuccessor();
		const { exactCanonicalGenesisAnchorPreimageBytes, exactCanonicalLatchedAclBytes } = fixture.invite;
		const close = { offer, exactCanonicalClosedAnchorPreimageBytes: exactCanonicalGenesisAnchorPreimageBytes };
		const closed = readClosedRoomEpoch({ ...close, archiveIndexSize: 0 });
		expect(closed).toMatchObject({ objectId: fixture.objectId, epoch: 0, archiveIndexRoot: EMPTY_ROOT });

		const authorityChain = chainOf(fixture.objectId);
		const cert = mintGuildCertFromRoomClose({
			...closed,
			exactCanonicalLatchedAclBytes,
			authorityChain,
			signers: REALM.signers.slice(1),
		});
		expect(cert.sealCert).toMatchObject({ cutDigest: closed.cutDigest, aclDigest: closed.aclDigest });
		expect(verifyGuildStateCert(cert, authorityChain.pin).ok).toBe(true);
		const channel = createDelegatedChannelState({
			channelObjectId: "channel:general",
			guildTrustPin: authorityChain.pin,
		});
		expect(advanceChannelGuildCert(channel, cert)).toMatchObject({ ok: true });

		// Evidence of another close must not be mixed in.
		const anchor = decodeCanonical(exactCanonicalGenesisAnchorPreimageBytes) as Record<string, unknown>;
		const cut = decodeCanonical(offer.exactCanonicalCutValueBytes) as Record<string, unknown>;
		const read = (changes: Partial<Parameters<typeof readClosedRoomEpoch>[0]>) => (): unknown =>
			readClosedRoomEpoch({ ...close, archiveIndexSize: 0, ...changes });
		expect(
			read({ exactCanonicalClosedAnchorPreimageBytes: encodeCanonical({ ...anchor, stateDigest: digest("x") }) })
		).toThrow("cut does not close the given anchor");
		expect(
			read({ offer: { ...offer, exactCanonicalCutValueBytes: encodeCanonical({ ...cut, aclDigest: digest("x") }) } })
		).toThrow("successor anchor does not commit to the cut");
		expect(read({ archiveIndexSize: 1 })).toThrow("archive index size does not match its root");
		const trust = recordOf(offer.exactCanonicalTrustStateRecordBytes);
		expect(
			read({ offer: { ...offer, exactCanonicalTrustStateRecordBytes: encodeCanonical({ ...trust, currentEpoch: 7 }) } })
		).toThrow("trust state does not describe the successor anchor");
		// Nor may the certificate carry an ACL the epoch never latched.
		const acl = decodeCanonical(exactCanonicalLatchedAclBytes) as Record<string, unknown>;
		expect(() =>
			mintGuildCertFromRoomClose({
				...closed,
				exactCanonicalLatchedAclBytes: encodeCanonical({ ...acl, members: (acl.members as unknown[]).slice(1) }),
				authorityChain,
				signers: REALM.signers,
			})
		).toThrow();
	}, 60_000);

	it("seals only with the authority that its chain puts in force at the closed epoch", () => {
		const genesis = chainOf(SOURCE, CREATOR.authority);
		const authorityChain: AuthorityChain = {
			...genesis,
			handoffs: [
				mintAuthorityHandoffLink({
					objectId: SOURCE,
					fromAuthorityEpoch: 0,
					effectiveEpoch: 3,
					previousAuthority: CREATOR.authority,
					nextAuthority: REALM.authority,
					signers: CREATOR.signers,
				}),
			],
		};
		const seal = (epoch: number, signers: readonly SignerKeyMaterial[], objectId = SOURCE): unknown => {
			const cert = mintEpochSealFromRoomClose({
				objectId,
				epoch,
				cutDigest: digest("cut"),
				aclDigest: digest("acl"),
				archiveIndexRoot: EMPTY_ROOT,
				archiveIndexSize: 0,
				authorityChain,
				signers,
			});
			return verifyEpochSealCert(cert, authorityChain, genesis.pin).ok;
		};
		expect(seal(2, CREATOR.signers)).toBe(true);
		expect(seal(3, REALM.signers.slice(0, 2))).toBe(true);
		expect(() => seal(3, CREATOR.signers)).toThrow();
		expect(() => seal(3, REALM.signers.slice(0, 1))).toThrow();
		expect(() => seal(2, REALM.signers)).toThrow();
		expect(() => seal(2, CREATOR.signers, DESTINATION)).toThrow("authority chain belongs to another object");
	});

	it("upgrades a live certificate to one that redeems from the archive alone", async () => {
		const { input, liveCert } = await sealedEpoch();
		const result = await archiveEpochAndUpgradeTransferCert(input);
		const { pin } = input.authorityChain;
		expect(result.archivedCert.cutProof.mode).toBe("archived");
		expect(result.archiveRootSealCert).toMatchObject({
			epoch: 1,
			archiveIndexRoot: result.archiveIndexRoot,
			archiveIndexSize: result.segments.length,
		});
		expect(result.segments).toContain(result.archiveSegment);
		expect(verifyTransferCert(result.archivedCert, pin).ok).toBe(true);
		const destination = createDestinationSagaShard({ objectId: DESTINATION });
		expect(destinationRedeemTransferCert(destination, result.archivedCert, pin).status).toBe("redeemed");
		expect(destinationRedeemTransferCert(destination, liveCert, pin).status).toBe("duplicate");
		expect(destination.ownedAssets.size).toBe(1);
	});

	it("signs nothing for a reserve log or anchor other than the sealed one", async () => {
		const { input } = await sealedEpoch();
		const anchor = recordOf(input.exactCanonicalEpochAnchorPreimageBytes);
		const anchored = (changes: Record<string, unknown>): Partial<ArchiveEpochAndUpgradeInput> => ({
			exactCanonicalEpochAnchorPreimageBytes: encodeCanonical({ ...anchor, ...changes }),
		});
		const { transferRecords, successor } = input;
		const cases: [Partial<ArchiveEpochAndUpgradeInput>, string][] = [
			[{ transferRecords: [...transferRecords].reverse() }, "not the sealed reserve log"],
			[{ transferRecords: transferRecords.slice(0, 1) }, "not the sealed reserve log"],
			[{ successor: { ...successor, epoch: 0 } }, "sealed in a later epoch"],
			[{ authorityChain: chainOf(SOURCE, CREATOR.authority) }, "live certificate does not verify"],
			[anchored({ epoch: 1 }), "anchor belongs to another epoch"],
			[anchored({ archiveIndexRoot: digest("other archive") }), "does not commit to the given history"],
			[anchored({ aclDigest: digest("other acl") }), "does not commit to the given history"],
		];
		for (const [changes, reason] of cases)
			await expect(archiveEpochAndUpgradeTransferCert({ ...input, ...changes })).rejects.toThrow(reason);
		await expect(
			archiveEpochAndUpgradeTransferCert({ ...input, signers: REALM.signers.slice(0, 1) })
		).rejects.toThrow();
	});

	it("accepts no second anchor for one live certificate", async () => {
		const { input } = await sealedEpoch();
		const anchor = recordOf(input.exactCanonicalEpochAnchorPreimageBytes);
		// The archived vertices name their anchor, so each accepted variant would be another archive root for one seal.
		for (const field of [
			"stateDigest",
			"cutDigest",
			"signerSetDigest",
			"profileDigest",
			"blueprintDigest",
			"parametersDigest",
			"previousAnchor",
			"surplus",
		]) {
			const bytes = encodeCanonical({ ...anchor, [field]: digest("substitute") });
			const changed = { ...input, exactCanonicalEpochAnchorPreimageBytes: bytes };
			await expect(archiveEpochAndUpgradeTransferCert(changed), field).rejects.toThrow("does not follow from the seal");
			const trustedAnchorDigest = digestOf(ANCHOR_DOMAIN, input.exactCanonicalEpochAnchorPreimageBytes);
			await expect(archiveEpochAndUpgradeTransferCert({ ...changed, trustedAnchorDigest }), field).rejects.toThrow(
				"anchor is not the trusted one"
			);
		}
		// A room's own anchor does not follow from the seal, so its digest must come from somewhere else.
		const room = encodeCanonical({ ...anchor, stateDigest: digest("room state") });
		const result = await archiveEpochAndUpgradeTransferCert({
			...input,
			exactCanonicalEpochAnchorPreimageBytes: room,
			trustedAnchorDigest: digestOf(ANCHOR_DOMAIN, room),
		});
		expect(verifyTransferCert(result.archivedCert, input.authorityChain.pin).ok).toBe(true);
	});

	it("does not hand the archive root to an authority the live certificate shows to be retired", async () => {
		const genesis = chainOf(SOURCE, CREATOR.authority);
		const handoff = (
			effectiveEpoch: number,
			from: ReturnType<typeof governance>,
			to: ReturnType<typeof governance>,
			fromAuthorityEpoch = 0
		): AuthorityChain["handoffs"][number] =>
			mintAuthorityHandoffLink({
				objectId: SOURCE,
				fromAuthorityEpoch,
				effectiveEpoch,
				previousAuthority: from.authority,
				nextAuthority: to.authority,
				signers: from.signers.slice(0, from.authority.quorum),
			});
		const honest: AuthorityChain = { ...genesis, handoffs: [handoff(3, CREATOR, REALM)] };
		// Sealed by the creator in epoch 2, delivered after the realm quorum took over in epoch 3.
		const { input } = await sealedEpoch({ epoch: 2, authorityChain: honest, signers: CREATOR.signers });
		const successor = { ...input.successor, epoch: 4 };
		const rival = governance("rival-1", "rival-2", "rival-3");
		const forked: AuthorityChain = { ...genesis, handoffs: [handoff(3, CREATOR, rival)] };
		for (const [authorityChain, signers, reason] of [
			[genesis, CREATOR.signers, "authority-handoff-superseded"],
			[forked, rival.signers.slice(0, 2), "authority-handoff-chain-fork"],
		] as const) {
			await expect(
				archiveEpochAndUpgradeTransferCert({ ...input, successor, authorityChain, signers })
			).rejects.toThrow(`authority chain does not extend the certificate's: ${reason}`);
		}
		const extended: AuthorityChain = { ...honest, handoffs: [...honest.handoffs, handoff(4, REALM, rival, 3)] };
		for (const [authorityChain, signers] of [
			[honest, REALM.signers.slice(0, 2)],
			[extended, rival.signers.slice(0, 2)],
		] as const) {
			const { archivedCert } = await archiveEpochAndUpgradeTransferCert({
				...input,
				successor,
				authorityChain,
				signers,
			});
			expect(archivedCert.authorityChain.handoffs).toHaveLength(authorityChain.handoffs.length);
			expect(verifyTransferCert(archivedCert, genesis.pin).ok).toBe(true);
		}
	});

	it("archives what it verified, whatever the caller does to the input afterwards", async () => {
		const expected = await archiveEpochAndUpgradeTransferCert((await sealedEpoch()).input);
		const { input } = await sealedEpoch();
		const mutable = structuredClone(input) as {
			-readonly [Key in keyof ArchiveEpochAndUpgradeInput]: ArchiveEpochAndUpgradeInput[Key];
		};
		const running = archiveEpochAndUpgradeTransferCert(mutable);
		const records = mutable.transferRecords as Uint8Array[];
		const forged = encodeTransferOpLeaf({
			...mutable.liveCert,
			reservation: { ...mutable.liveCert.reservation, recipient: "mallory" },
		});
		must(records[0]).fill(0);
		records[1] = forged;
		records.push(forged);
		mutable.exactCanonicalEpochAnchorPreimageBytes.fill(0);
		for (const { secretKey } of mutable.signers) secretKey.fill(1);
		Object.assign(mutable.liveCert.sealCert, { cutDigest: digest("x"), aclDigest: digest("x"), archiveIndexSize: 9 });
		Object.assign(mutable.liveCert, { epoch: 9, opRef: "other" });
		Object.assign(mutable.successor, { epoch: 9, cutDigest: digest("x") });
		(mutable.authorityChain.handoffs as unknown[]).push({});
		const result = await running;
		expect(encodeTransferCert(result.archivedCert)).toEqual(encodeTransferCert(expected.archivedCert));
		expect(result.segments).toEqual(expected.segments);
		expect(result.archiveIndexRoot).toBe(expected.archiveIndexRoot);
	});

	it("extends only the archive index that the original seal commits to", async () => {
		const first = (await sealedEpoch()).input;
		const archived = await archiveEpochAndUpgradeTransferCert(first);
		// The same epoch archived by another writer: a well-formed index with another root.
		const divergent = await archiveEpochAndUpgradeTransferCert({ ...first, archiveWriter: must(REALM.signers[2]) });
		expect(divergent.archiveIndexRoot).not.toBe(archived.archiveIndexRoot);

		const { input } = await sealedEpoch({ epoch: 2, archived });
		const second = await archiveEpochAndUpgradeTransferCert(input);
		expect(second.archiveIndexSize).toBe(archived.archiveIndexSize + second.segments.length);
		expect(second.indexEntries.slice(0, archived.archiveIndexSize)).toEqual(archived.indexEntries);
		expect(verifyTransferCert(second.archivedCert, input.authorityChain.pin).ok).toBe(true);
		const { trustedAnchorDigest: _trusted, ...unanchored } = input;
		await expect(archiveEpochAndUpgradeTransferCert(unanchored)).rejects.toThrow("needs a trusted anchor digest");
		await expect(archiveEpochAndUpgradeTransferCert({ ...input, previousIndexEntries: [] })).rejects.toThrow(
			"do not extend the sealed archive index"
		);

		// Anchor, history and entries agree with each other, but not with the seal.
		const diverging = await sealedEpoch({ epoch: 2, archived, presented: divergent });
		await expect(archiveEpochAndUpgradeTransferCert(diverging.input)).rejects.toThrow(
			"do not extend the sealed archive index"
		);
		// The seal may commit to a prefix of what has been archived since, but the anchor must commit to all of it.
		const later = await sealedEpoch({ epoch: 3, archived, presented: second });
		await archiveEpochAndUpgradeTransferCert(later.input);
		await expect(
			archiveEpochAndUpgradeTransferCert({ ...later.input, previousIndexEntries: archived.indexEntries })
		).rejects.toThrow("does not commit to the given history and archive index");
	});

	describe("closed-room extraction", () => {
		type Fields = Record<string, unknown>;
		interface Close {
			readonly anchor: Fields;
			readonly cut: Fields;
			readonly genesisAnchorDigest: string;
		}
		type Edit = (record: Fields) => Fields;
		const same: Edit = (record) => record;

		/** Encodes a close, optionally changing the successor anchor and the trust record that follow from it. */
		function offerOf(
			{ anchor, cut, genesisAnchorDigest }: Close,
			edit: { successor?: Edit; trust?: Edit } = {}
		): Pick<Parameters<typeof readClosedRoomEpoch>[0], "offer" | "exactCanonicalClosedAnchorPreimageBytes"> & {
			successor: Fields;
		} {
			const exactCanonicalCutValueBytes = encodeCanonical(cut);
			const successor = (edit.successor ?? same)({
				...anchor,
				epoch: (anchor.epoch as number) + 1,
				aclDigest: cut.aclDigest,
				archiveIndexRoot: cut.archiveIndexRoot,
				cutDigest: digestOf(CUT_DOMAIN, exactCanonicalCutValueBytes),
				historyRoot: cut.historyRoot,
				historySize: cut.historySize,
				previousAnchor: cut.previousAnchor,
				stateDigest: cut.stateDigest,
			});
			const successorBytes = encodeCanonical(successor);
			const trust = (edit.trust ?? same)({
				kind: "drp-anchor-trust-state",
				version: 1,
				objectId: anchor.objectId,
				currentEpoch: successor.epoch,
				currentAnchorDigest: digestOf(ANCHOR_DOMAIN, successorBytes),
				exactCanonicalCurrentAnchorPreimageBytes: successorBytes,
				genesisAnchorDigest,
			});
			return {
				successor,
				exactCanonicalClosedAnchorPreimageBytes: encodeCanonical(anchor),
				offer: { exactCanonicalCutValueBytes, exactCanonicalTrustStateRecordBytes: encodeCanonical(trust) },
			};
		}

		function cutOf(anchor: Fields, fields: Fields): Fields {
			return {
				kind: "drp-hard-epoch-cut",
				protocolMajor: 3,
				objectId: anchor.objectId,
				epoch: anchor.epoch,
				aclDigest: digest("next acl"),
				archiveIndexRoot: anchor.archiveIndexRoot,
				blueprintDigest: anchor.blueprintDigest,
				closeSetCount: 1,
				closeSetRoot: digest("close set"),
				historyRoot: digest("history"),
				historySize: (anchor.historySize as number) + 1,
				previousAnchor: digestOf(ANCHOR_DOMAIN, encodeCanonical(anchor)),
				previousCutDigest: anchor.cutDigest,
				previousHistoryRoot: anchor.historyRoot,
				previousHistorySize: anchor.historySize,
				stateDigest: digest("next state"),
				...fields,
			};
		}

		/** Epoch 0 closes and appends its archive; epoch 1 closes without appending. */
		async function closes(): Promise<{ appending: Close; plain: Close; size: number; root: string }> {
			const { input } = await sealedEpoch();
			const {
				closedArchive,
				limits,
				archiveIndexSize: size,
				archiveIndexRoot: root,
			} = await archiveEpochAndUpgradeTransferCert(input);
			const { binding } = await deriveClosedEpochArchiveAppend({
				archive: closedArchive,
				expectedPreviousRoot: EMPTY_ROOT,
				previousSnapshot: new CompactMerkleAccumulator().snapshot(),
				previousEndOrdinal: -1,
				limits,
			});
			const anchor = recordOf(input.exactCanonicalEpochAnchorPreimageBytes);
			const genesisAnchorDigest = closedArchive.sourceAnchorDigest;
			const cut = cutOf(anchor, {
				archiveAppend: binding,
				archiveIndexRoot: root,
				closeSetCount: closedArchive.historySize,
				closeSetRoot: closedArchive.closeSetRoot,
				historyRoot: closedArchive.historyRoot,
				historySize: closedArchive.historySize,
			});
			const appending = { anchor, cut, genesisAnchorDigest };
			const next = offerOf(appending).successor;
			return { appending, plain: { anchor: next, cut: cutOf(next, {}), genesisAnchorDigest }, size, root };
		}

		it("takes the archive index size only from the cut's certified append", async () => {
			const { appending, size, root } = await closes();
			const close = offerOf(appending);
			expect(readClosedRoomEpoch({ ...close, archiveIndexSize: size })).toMatchObject({
				epoch: 0,
				archiveIndexRoot: root,
				archiveIndexSize: size,
			});
			for (const archiveIndexSize of [size + 1, size + 1000]) {
				expect(() => readClosedRoomEpoch({ ...close, archiveIndexSize })).toThrow("not the one the cut certifies");
				// A manifest cannot overrule the cut.
				const archiveManifest = { objectId: SOURCE, archiveRootDigest: root, archiveIndexSize };
				expect(() => readClosedRoomEpoch({ ...close, archiveIndexSize, archiveManifest })).toThrow(
					"not the one the cut certifies"
				);
			}
		});

		it("refuses an append that belongs to another cut", async () => {
			const { appending, size } = await closes();
			const append = appending.cut.archiveAppend as Fields;
			const changes: unknown[] = [
				null,
				{ ...append, kind: "other" },
				{ ...append, version: 2 },
				{ ...append, objectId: DESTINATION },
				{ ...append, sourceEpoch: 1 },
				{ ...append, sourceAnchorDigest: digest("x") },
				{ ...append, sourceCloseSetRoot: digest("x") },
				{ ...append, sourceHistoryRoot: digest("x") },
				{ ...append, previousHistorySize: 1 },
				{ ...append, historySize: 99 },
				{ ...append, previousArchiveIndexRoot: digest("x") },
				{ ...append, targetArchiveIndexRoot: digest("x") },
				{ ...append, previousIndexSize: 1, indexSize: size + 1 },
				{ ...append, indexSize: size + 1 },
				{ ...append, segments: [] },
			];
			for (const archiveAppend of changes) {
				const close = offerOf({ ...appending, cut: { ...appending.cut, archiveAppend } });
				for (const archiveIndexSize of [size, size + 1]) {
					expect(() => readClosedRoomEpoch({ ...close, archiveIndexSize })).toThrow(
						"archive append does not belong to the cut"
					);
				}
			}
		});

		it("binds the manifest to the room and root when the cut appended nothing", async () => {
			const { plain, size, root } = await closes();
			const close = { ...offerOf(plain), archiveIndexSize: size };
			const archiveManifest = { objectId: SOURCE, archiveRootDigest: root, archiveIndexSize: size };
			expect(readClosedRoomEpoch({ ...close, archiveManifest })).toMatchObject({ epoch: 1, archiveIndexSize: size });
			expect(() => readClosedRoomEpoch(close)).toThrow("archive manifest is required");
			for (const change of [
				{ objectId: DESTINATION },
				{ archiveRootDigest: digest("x") },
				{ archiveIndexSize: size + 1 },
			]) {
				expect(() => readClosedRoomEpoch({ ...close, archiveManifest: { ...archiveManifest, ...change } })).toThrow(
					"archive manifest describes another index"
				);
			}
			const moved = offerOf({ ...plain, cut: { ...plain.cut, archiveIndexRoot: digest("x") } });
			expect(() => readClosedRoomEpoch({ ...close, ...moved, archiveManifest })).toThrow(
				"archive index changed without an append"
			);
		});

		it("refuses a trust record or successor anchor that contradicts the close", async () => {
			const { appending, plain, size, root } = await closes();
			const read = (close: Close, edit: Parameters<typeof offerOf>[1]) => (): unknown =>
				readClosedRoomEpoch({
					...offerOf(close, edit),
					archiveIndexSize: size,
					archiveManifest: { objectId: SOURCE, archiveRootDigest: root, archiveIndexSize: size },
				});
			expect(read(plain, {})).not.toThrow();
			for (const change of [
				{ kind: "drp-certified-anchor-trust-state" },
				{ version: 2 },
				{ objectId: DESTINATION },
				{ currentEpoch: 1 },
				{ currentEpoch: 3 },
				{ currentAnchorDigest: digest("x") },
				{ genesisAnchorDigest: "x" },
			]) {
				expect(read(plain, { trust: (record) => ({ ...record, ...change }) }), JSON.stringify(change)).toThrow(
					"trust state does not describe the successor anchor"
				);
			}
			// Epoch 0 is the genesis epoch, so its anchor is the room's genesis anchor.
			expect(read({ ...appending, genesisAnchorDigest: digest("x") }, {})).toThrow("trust state does not describe");

			for (const field of [
				"historyRoot",
				"stateDigest",
				"blueprintDigest",
				"parametersDigest",
				"profileDigest",
				"signerSetDigest",
				"cryptoSuiteId",
			]) {
				const successor: Edit = (record) => ({ ...record, [field]: digest("x") });
				expect(read(plain, { successor }), field).toThrow(`successor anchor contradicts the close: ${field}`);
			}
			expect(read(plain, { successor: (record) => ({ ...record, historySize: 1 }) })).toThrow("historySize");
			expect(read(plain, { successor: (record) => ({ ...record, surplus: 1 }) })).toThrow("unknown fields");

			for (const change of [
				{ previousCutDigest: digest("x") },
				{ previousHistoryRoot: digest("x") },
				{ previousHistorySize: 0, historySize: 1 },
				{ closeSetCount: 5 },
				{ closeSetCount: 0, historySize: plain.anchor.historySize },
			]) {
				expect(read({ ...plain, cut: { ...plain.cut, ...change } }, {}), JSON.stringify(change)).toThrow(
					"cut does not continue the closed epoch's history"
				);
			}
		});
	});
});
