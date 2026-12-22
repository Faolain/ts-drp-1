import { ed25519 } from "@noble/curves/ed25519.js";
import { decodeCanonical, encodeCanonical, hashDomain } from "@ts-drp/canonical";
import { buildMerkleTree, EMPTY_MERKLE_ROOT, inclusionProof } from "@ts-drp/compaction";
import type { SnapshotChunkProtocolPort } from "@ts-drp/network/snapshot-transfer";
import { releaseRollbackGeneration, rollbackPolicyDigest } from "@ts-drp/node/v3-room";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { closeFixtures } from "./fixtures/track-m/room-retention-fixture.js";
import { gridRoom } from "./fixtures/track-s/first-lull-reopen.js";
import {
	advanceChannelGuildCert,
	type AuthorityChain,
	type AuthoritySet,
	buildEpochOpMerkleTree,
	bytesToHex,
	computeTransferCutDigest,
	createDelegatedChannelState,
	createDestinationSagaShard,
	createObjectTrustPin,
	destinationRedeemTransferCert,
	encodeTransferOpLeaf,
	mintAuthorityHandoffLink,
	mintLiveTransferCert,
	type SignerKeyMaterial,
	type TransferCert,
	verifyEpochSealCert,
	verifyGuildStateCert,
	verifyTransferCert,
} from "../packages/sharding/src/index.js";
import {
	type ArchivedEpochTransfer,
	type ArchiveEpochAndUpgradeInput,
	archiveEpochAndUpgradeTransferCert,
	mintEpochSealFromRoomClose,
	mintGuildCertFromRoomClose,
	readClosedRoomEpoch,
} from "../packages/sharding/src/live-room-bridge.js";
import {
	createSqliteOpenReserveTracker,
	createSqliteRollbackMaintenance,
	type OpenReserveCensus,
	withSqliteOpenReserveEpochs,
} from "../packages/storage-node/src/internal/archive-release.js";
import {
	runTrackSCrossShardChaos,
	TRACK_S_ASSETS,
	TRACK_S_DEFAULT_SEED,
} from "../scripts/production-hardening/track-s-cross-shard-chaos.mjs";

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

/** Two reserves sealed in epoch 0 of one inventory, and what the bridge needs to archive that epoch. */
async function sealedEpoch(): Promise<{ input: ArchiveEpochAndUpgradeInput; liveCert: TransferCert }> {
	const authorityChain = chainOf(SOURCE);
	const aclDigest = digest("acl");
	const reserves = ["sword", "shield"].map((assetId) => ({
		srcObjectId: SOURCE,
		epoch: 0,
		opRef: `reserve-${assetId}`,
		reservation: {
			assetId,
			srcObjectId: SOURCE,
			dstObjectId: DESTINATION,
			owner: "alice",
			recipient: "bob",
			nonce: `nonce-${assetId}`,
			ttlEpochs: 4,
		},
	}));
	const transferRecords = reserves.map(encodeTransferOpLeaf);
	const ops = await buildEpochOpMerkleTree(transferRecords);
	const sealCert = mintEpochSealFromRoomClose({
		objectId: SOURCE,
		epoch: 0,
		cutDigest: computeTransferCutDigest(SOURCE, 0, ops.rootHex, aclDigest, ops.tree.size),
		aclDigest,
		archiveIndexRoot: EMPTY_ROOT,
		archiveIndexSize: 0,
		authorityChain,
		signers: REALM.signers.slice(0, 2),
	});
	const liveCert = mintLiveTransferCert({
		...must(reserves[0]),
		sealCert,
		authorityChain,
		opMerkleRoot: ops.rootHex,
		opInclusionProof: ops.getInclusionProof(0),
	});
	const exactCanonicalEpochAnchorPreimageBytes = encodeCanonical({
		kind: "drp-epoch-anchor",
		protocolMajor: 3,
		objectId: SOURCE,
		epoch: 0,
		aclDigest,
		archiveIndexRoot: EMPTY_ROOT,
		blueprintDigest: digest("blueprint"),
		cryptoSuiteId: "ed25519-sha256-v3",
		cutDigest: digest("previous cut"),
		historyRoot: EMPTY_ROOT,
		historySize: 0,
		parametersDigest: digest("parameters"),
		previousAnchor: digest("previous anchor"),
		profileDigest: digest("profile"),
		signerSetDigest: digest("signers"),
		stateDigest: digest("state"),
	});
	return {
		liveCert,
		input: {
			liveCert,
			exactCanonicalEpochAnchorPreimageBytes,
			transferRecords,
			successor: { epoch: 1, cutDigest: digest("next cut"), aclDigest },
			authorityChain,
			signers: REALM.signers.slice(0, 2),
		},
	};
}

describe("Track S cross-shard chaos (real processes, sockets, SQLite files and SIGKILL)", () => {
	// A run takes 8 to 10 seconds of CPU over 14 process starts. The limit leaves room for an overloaded machine.
	it("conserves every asset through revocation, crashes, partition, archival and authority rotation", async () => {
		const report = await runTrackSCrossShardChaos();

		expect(report.seed).toBe(TRACK_S_DEFAULT_SEED);
		expect(report.processes).toMatchObject({ shards: 9, spawned: 14, orphans: 0 });
		expect(new Set(report.processes.pids).size).toBe(14);
		expect(report.processes.pids).not.toContain(process.pid);
		expect(existsSync(report.directory)).toBe(false);
		expect(report.faults).toEqual({
			respawns: 5,
			droppedConnections: 2,
			duplicatedFrames: 4,
			delayedFrames: 1,
			lostReplies: 1,
			sigkills: ["raid", "bob", "dave", "alice", "bob"],
		});

		const { guildRevocation, tradeAcrossZones, partitionAndTombstone, archivedRedemption, retiredAuthority } =
			report.phases;
		expect(Object.keys(guildRevocation.rejections)).toHaveLength(4);
		for (const reasons of Object.values(guildRevocation.rejections)) {
			expect(reasons).toEqual(["author-revoked-or-unauthorized", "stale-guild-epoch", "guild-authority-superseded"]);
		}
		expect(tradeAcrossZones.afterCrash).toEqual(["duplicate", "duplicate"]);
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
			presence: { alice: "dungeon", bob: "dungeon" },
		});
	}, 180_000);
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
		expect(await reporting({})).toBe("ROLLBACK_PINNED");
		expect(await reporting([])).toBe("RELEASED");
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
		const anchor = decodeCanonical(input.exactCanonicalEpochAnchorPreimageBytes) as Record<string, unknown>;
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
});
