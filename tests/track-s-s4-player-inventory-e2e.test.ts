import { ed25519 } from "@noble/curves/ed25519.js";
import { decodeCanonical, encodeCanonical } from "@ts-drp/canonical";
import { verifyArchiveIndexEntry } from "@ts-drp/compaction";
import { deriveCreatorBoundObjectId, verifyEpochSealCert } from "@ts-drp/sharding/authority-chain";
import { describe, expect, it } from "vitest";

import {
	assertGlobalAssetConservation,
	BilateralInventoryTradeCoordinator,
	type InventoryAsset,
	PlayerInventoryObject,
	verifyInventoryTransferCert,
} from "../packages/sharding/src/player-inventory.js";
import {
	assertZoneHoldsNoConservedAssets,
	ZoneCrossingController,
	ZoneWorldShard,
} from "../packages/sharding/src/zone-crossing.js";

function key(signerId: string, seed: number): { signerId: string; secretKey: Uint8Array; publicKey: Uint8Array } {
	const secretKey = new Uint8Array(32).fill(seed);
	return { signerId, secretKey, publicKey: ed25519.getPublicKey(secretKey) };
}
const alice = key("alice", 1);
const bob = key("bob", 2);
const authorities = [[alice], [bob]] as const;
const sword = "sword-001";
const shield = "shield-002";
const gem = "gem-003";
const position = { x: 1, y: 2 };
const terms = {
	tradeId: "swap-1",
	offers: [
		{ assetId: sword, nonce: "n1" },
		{ assetId: shield, nonce: "n2" },
	],
	ttlEpochs: 5,
} as const;

function asset(assetId: string, ownerId: string): InventoryAsset {
	return {
		assetId,
		ownerId,
		kind: assetId.split("-")[0],
		quantity: 1,
		originObjectId: "forge",
		metadataDigest: "a".repeat(64),
	};
}
function setup(
	ids: string[] = [sword],
	other: string[] = [shield]
): {
	a: PlayerInventoryObject;
	b: PlayerInventoryObject;
	zones: ZoneWorldShard[];
	A: ZoneWorldShard;
	B: ZoneWorldShard;
	C: ZoneWorldShard;
	D: ZoneWorldShard;
	controller: ZoneCrossingController;
	trade: BilateralInventoryTradeCoordinator;
	check(): void;
} {
	const a = new PlayerInventoryObject(
		"alice",
		alice.publicKey,
		ids.map((id) => asset(id, "alice")),
		7
	);
	const b = new PlayerInventoryObject(
		"bob",
		bob.publicKey,
		other.map((id) => asset(id, "bob")),
		42
	);
	const zones = ["A", "B", "C", "D"].map((id) => new ZoneWorldShard(id));
	const [A, B, C, D] = zones;
	const controller = new ZoneCrossingController(key("world", 3));
	function check(): void {
		for (const zone of zones) assertZoneHoldsNoConservedAssets(zone);
		expect([...assertGlobalAssetConservation([a, b])].sort()).toEqual([...ids, ...other].sort().map((id) => [id, 1]));
	}
	A.joinZone("alice", { ...position, inventoryObjectId: a.inventoryObjectId });
	check();
	B.joinZone("bob", { ...position, inventoryObjectId: b.inventoryObjectId });
	check();
	const trade = new BilateralInventoryTradeCoordinator(a, b, terms);
	return { a, b, zones, A, B, C, D, controller, trade, check };
}

describe("S4 inventory continuity across zone handoffs", () => {
	it("swaps a sword and shield across four zones with independent seals and duplicate deliveries", async () => {
		const { a, b, A, B, C, D, controller, trade, check } = setup();
		expect(a.inventoryObjectId).toBe(deriveCreatorBoundObjectId("player-inventory", alice.publicKey, "alice"));
		const agreement = trade.coSign(alice.secretKey, bob.secretKey);
		check();
		controller.crossZone("bob", B, A, position);
		check();
		trade.reserve(agreement);
		check();
		expect(a.activeAssets).toHaveLength(0);
		expect(b.activeAssets).toHaveLength(0);
		const before = [a.serialize(), b.serialize()];
		const receipt = controller.crossZone("alice", A, C, { x: 10, y: 0 });
		expect(controller.verify(receipt)).toBe(true);
		expect(receipt).toMatchObject({
			playerId: "alice",
			inventoryObjectId: a.inventoryObjectId,
			fromZoneId: "A",
			toZoneId: "C",
		});
		check();
		controller.crossZone("bob", A, D, position);
		check();
		expect([a.serialize(), b.serialize()]).toEqual(before);
		expect(A.playerPositions.size).toBe(0);
		expect(C.playerPositions.get("alice")?.inventoryObjectId).toBe(a.inventoryObjectId);
		expect(D.playerPositions.get("bob")?.inventoryObjectId).toBe(b.inventoryObjectId);
		await a.sealEpoch([alice]);
		check();
		await b.sealEpoch([bob]);
		check();
		const certs = trade.certificates();
		check();
		expect(certs[0]).toMatchObject({
			epoch: 7,
			srcObjectId: a.inventoryObjectId,
			reservation: { dstObjectId: b.inventoryObjectId },
			cutProof: { mode: "live" },
		});
		expect(certs[1].epoch).toBe(42);
		expect(verifyInventoryTransferCert(certs[0], a.pin).ok).toBe(true);
		expect(verifyInventoryTransferCert(certs[1], b.pin).ok).toBe(true);
		expect(() => b.redeem(certs[0], a.pin, [bob])).toThrow(/bilateral/);
		const receipts = trade.redeem(certs, authorities);
		check();
		expect(trade.redeem(certs, authorities)).toEqual(receipts);
		check();
		expect(() => trade.abort(authorities)).toThrow();
		check();
		trade.finalize(receipts);
		check();
		expect(a.activeAssets).toEqual([asset(shield, "alice")]);
		expect(b.activeAssets).toEqual([asset(sword, "bob")]);
	});
	it("recovers the gem only after durable non-redemption and rejects late delivery after reload", async () => {
		const { a, b, A, B, controller, check } = setup([gem], []);
		const record = a.reserve(gem, b.pin, "gem-send", 1);
		check();
		await a.sealEpoch([alice]);
		check();
		const cert = a.mintTransferCert("gem-send");
		controller.crossZone("alice", A, B, position);
		check();
		expect(() => a.pruneEpoch(7)).toThrow(/unreconciled/);
		expect(a.activeAssets).toHaveLength(0);
		const no = b.attestNonRedemption(record, [bob]);
		check();
		expect(() => a.abort({ ...no, signatures: [] })).toThrow();
		check();
		expect(() => b.redeem(cert, a.pin, [bob])).toThrow(/tombstone/);
		a.abort(no);
		check();
		expect(a.activeAssets).toEqual([asset(gem, "alice")]);
		a.pruneEpoch(7);
		const restored = PlayerInventoryObject.restore(b.serialize(), b.pin);
		expect(() => restored.redeem(cert, a.pin, [bob])).toThrow(/tombstone/);
		expect(() => a.reserve(gem, b.pin, "gem-send", 1)).toThrow(/nonce/);
		expect(assertGlobalAssetConservation([a, restored]).get(gem)).toBe(1);
	});

	it("proves an archived reserve through a 2-of-3 successor while the offline recipient changes zones", async () => {
		const { a, b, B, C, controller, check } = setup([gem, sword], []);
		await a.sealEpoch([alice]);
		await a.archiveEpoch(7, [alice]);
		a.pruneEpoch(7);
		const reserveEpoch = a.epoch;
		a.reserve(gem, b.pin, "g", 5);
		const second = a.reserve(sword, b.pin, "s", 5);
		await a.sealEpoch([alice]);
		check();
		const voters = [key("v1", 5), key("v2", 6), key("v3", 7)];
		a.rotateAuthority(
			{
				profile: "bft-quorum",
				quorum: 2,
				signers: voters.map(({ signerId, publicKey }) => ({ id: signerId, publicKey })),
			},
			[alice]
		);
		await expect(a.archiveEpoch(reserveEpoch, [voters[0]])).rejects.toThrow(/quorum/);
		await a.archiveEpoch(reserveEpoch, voters.slice(0, 2));
		check();
		expect(() => a.pruneEpoch(reserveEpoch)).toThrow(/unreconciled/);
		controller.crossZone("bob", B, C, position);
		const reloaded = PlayerInventoryObject.restore(a.serialize(), a.pin);
		expect(() => reloaded.pruneEpoch(reserveEpoch)).toThrow(/unreconciled/);
		const cert = reloaded.mintTransferCert("g");
		const proof = cert.cutProof;
		if (proof.mode !== "archived") throw new Error("expected archive proof");
		const rootSeal = proof.archiveRootSealCert;
		expect(proof.archiveIndexInclusionProof.auditPath).toHaveLength(1);
		expect(rootSeal.signatures).toHaveLength(2);
		expect(verifyEpochSealCert(rootSeal, cert.authorityChain, a.pin).ok).toBe(true);
		expect(
			verifyArchiveIndexEntry(
				proof.exactCanonicalArchiveIndexEntryBytes,
				proof.archiveIndexInclusionProof,
				rootSeal.archiveIndexRoot
			)
		).toBe(true);
		expect(proof.opInclusionProof.auditPath).toHaveLength(1);
		for (const cutProof of [
			{ ...proof, archivedEpoch: 8 },
			{ ...proof, opInclusionProof: { ...proof.opInclusionProof, auditPath: [] } },
			{ ...proof, archiveIndexInclusionProof: { ...proof.archiveIndexInclusionProof, auditPath: [] } },
			{ ...proof, archiveRootSealCert: { ...rootSeal, signatures: rootSeal.signatures.slice(0, 1) } },
		])
			expect(() => b.redeem({ ...cert, cutProof }, a.pin, [bob])).toThrow();
		expect(() => b.redeem({ ...cert, authorityChain: { pin: a.pin, handoffs: [] } }, a.pin, [bob])).toThrow();
		check();
		const yes = b.redeem(cert, a.pin, [bob]);
		check();
		expect(() => a.finalize({ ...yes, assetId: sword })).toThrow();
		a.finalize(yes);
		check();
		expect(() => a.pruneEpoch(reserveEpoch)).toThrow(/unreconciled/);
		a.abort(b.attestNonRedemption(second, [bob]));
		a.pruneEpoch(reserveEpoch);
		expect(() => a.mintTransferCert("g")).toThrow();
		check();
		const restored = PlayerInventoryObject.restore(b.serialize(), b.pin);
		expect(restored.redeem(cert, a.pin, [bob])).toEqual(yes);
		expect(restored.activeAssets).toEqual([asset(gem, "bob")]);
	});

	it("resumes a signed pending handoff and a half-sealed trade from canonical checkpoints", async () => {
		const { a, b, zones, A, C, controller, trade } = setup();
		trade.reserve(trade.coSign(alice.secretKey, bob.secretKey));
		await a.sealEpoch([alice]);
		const pending = controller.prepare("alice", A, C, position);
		const bytes = encodeCanonical({
			pending,
			zones: zones.map((z) => z.serialize()),
			a: a.serialize(),
			b: b.serialize(),
		});
		const snapshot = decodeCanonical(bytes) as {
			pending: typeof pending;
			zones: Uint8Array[];
			a: Uint8Array;
			b: Uint8Array;
		};
		const [start, , end] = snapshot.zones.map((z) => ZoneWorldShard.restore(z));
		const first = PlayerInventoryObject.restore(snapshot.a, a.pin);
		const second = PlayerInventoryObject.restore(snapshot.b, b.pin);
		const resumed = new ZoneCrossingController(key("world", 3));
		const swap = new BilateralInventoryTradeCoordinator(first, second, terms);
		const check = (): void => {
			expect(assertGlobalAssetConservation([first, second]).size).toBe(2);
		};
		check();
		resumed.handoffPlayerToZone(snapshot.pending, start, end);
		expect(start.playerPositions.size).toBe(0);
		expect(end.playerPositions.get("alice")?.inventoryObjectId).toBe(first.inventoryObjectId);
		expect(() => resumed.handoffPlayerToZone(snapshot.pending, start, end)).toThrow();
		check();
		await second.sealEpoch([bob]);
		const certs = swap.certificates();
		check();
		const receipts = swap.redeem(certs, authorities);
		check();
		swap.finalize(receipts);
		check();
		expect(first.activeAssets).toEqual([asset(shield, "alice")]);
		expect(second.activeAssets).toEqual([asset(sword, "bob")]);
	});

	it("requires both exact approvals before escrow and rolls back a failed second reserve", () => {
		const { a, b, trade, check } = setup([sword], [shield, gem]);
		const op = trade.coSign(alice.secretKey, bob.secretKey);
		expect(() => trade.reserve({ ...op, approvals: op.approvals.slice(0, 1) })).toThrow();
		const wrong = new BilateralInventoryTradeCoordinator(a, b, { ...terms, ttlEpochs: 3 });
		expect(() => wrong.reserve(op)).toThrow();
		expect(a.activeAssets).toHaveLength(1);
		check();
		b.reserve(gem, a.pin, "n2", 2);
		expect(() => trade.reserve(op)).toThrow(/nonce/);
		expect(a.reservations).toHaveLength(0);
		expect(a.activeAssets).toHaveLength(1);
		check();
	});

	it("rejects a bad second proof without delivering the first and cancels both escrows", async () => {
		const { trade, a, b, check } = setup();
		trade.reserve(trade.coSign(alice.secretKey, bob.secretKey));
		await trade.seal(authorities);
		const [first, second] = trade.certificates();
		expect(() => trade.redeem([first, second], [[], [bob]])).toThrow(/quorum/);
		expect(b.activeAssets).toHaveLength(0);
		expect(() => trade.redeem([first, { ...second, opRef: "fake" }], authorities)).toThrow();
		expect(b.activeAssets).toHaveLength(0);
		check();
		trade.abort(authorities);
		check();
		expect(a.activeAssets).toEqual([asset(sword, "alice")]);
		expect(b.activeAssets).toEqual([asset(shield, "bob")]);
		expect(() => trade.redeem([first, second], authorities)).toThrow();
	});

	it("times out on the source clock and still requires both signed tombstones", async () => {
		const { a, b, check } = setup();
		const swap = new BilateralInventoryTradeCoordinator(a, b, { ...terms, ttlEpochs: 2 });
		swap.reserve(swap.coSign(alice.secretKey, bob.secretKey));
		await swap.seal(authorities);
		await a.sealEpoch([alice]);
		expect(() => swap.redeem(swap.certificates(), authorities)).toThrow(/expired/);
		expect(() => swap.abort([[], [bob]])).toThrow();
		check();
		swap.abort(authorities);
		check();
		expect(a.activeAssets).toHaveLength(1);
		expect(b.activeAssets).toHaveLength(1);
	});

	it("rejects foreign pins, substituted assets and double recovery", async () => {
		const { a, b, check } = setup();
		const record = a.reserve(sword, b.pin, "one", 5);
		await a.sealEpoch([alice]);
		const cert = a.mintTransferCert("one");
		expect(verifyInventoryTransferCert(cert, b.pin).ok).toBe(false);
		expect(() => b.redeem({ ...cert, reservation: { ...cert.reservation, assetId: gem } }, a.pin, [bob])).toThrow();
		const receipt = b.redeem(cert, a.pin, [bob]);
		expect(() => b.attestNonRedemption(record, [bob])).toThrow();
		check();
		a.finalize(receipt);
		check();
		expect(() => assertGlobalAssetConservation([a])).toThrow();
		expect(() => assertGlobalAssetConservation([a, b, b])).toThrow();
	});

	it("replays both deliveries after finalization, pruning, reload and another crossing", async () => {
		const { a, b, A, B, C, controller, trade, check } = setup();
		trade.reserve(trade.coSign(alice.secretKey, bob.secretKey));
		await trade.seal(authorities);
		const certs = trade.certificates();
		controller.crossZone("alice", A, C, position);
		check();
		const receipts = trade.redeem(certs, authorities);
		controller.crossZone("bob", B, A, position);
		check();
		trade.finalize(receipts);
		a.pruneEpoch(certs[0].epoch);
		b.pruneEpoch(certs[1].epoch);
		check();
		const first = PlayerInventoryObject.restore(a.serialize(), a.pin);
		const second = PlayerInventoryObject.restore(b.serialize(), b.pin);
		const replay = new BilateralInventoryTradeCoordinator(first, second, terms);
		expect(replay.redeem(certs, [[], []])).toEqual(receipts);
		expect(assertGlobalAssetConservation([first, second]).size).toBe(2);
		expect(first.serialize()).toEqual(a.serialize());
		expect(second.serialize()).toEqual(b.serialize());
	});

	it("rejects asset smuggling, forged receipts and stale moves without changing presence", () => {
		const { A, C, controller, check } = setup();
		const bad = { ...position, loot: asset(sword, "alice") };
		expect(() => A.movePlayer("alice", bad)).toThrow();
		expect(() => C.joinZone("alice", { ...bad, inventoryObjectId: "fake" })).toThrow();
		expect(() => A.addEntity("tree", bad)).toThrow();
		const receipt = controller.prepare("alice", A, C, position);
		expect(() => controller.handoffPlayerToZone({ ...receipt, playerId: "bob" }, A, C)).toThrow();
		A.movePlayer("alice", { x: 4, y: 5 });
		expect(() => controller.handoffPlayerToZone(receipt, A, C)).toThrow();
		expect(A.playerPositions.has("alice")).toBe(true);
		expect(C.playerPositions.size).toBe(0);
		check();
	});
});
