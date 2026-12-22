import { ed25519 } from "@noble/curves/ed25519.js";
import { compareBytes, encodeCanonical } from "@ts-drp/canonical";
import { EMPTY_MERKLE_ROOT } from "@ts-drp/compaction";
import {
	advanceChannelGuildCert,
	applyChannelOperation,
	assertZoneHoldsNoConservedAssets,
	type AuthoritySet,
	bytesToHex,
	canonicalDomainHashHex,
	createDelegatedChannelState,
	createObjectTrustPin,
	type DelegatedChannelState,
	encodeCanonicalGuildAclSnapshot,
	type GuildStateCert,
	hydrateDelegatedChannelState,
	isAuthorAuthorizedByGuildAcl,
	mintAuthorityHandoffLink,
	mintEpochSealCert,
	mintGuildStateCert,
	ZoneCrossingController,
	type ZonePosition,
	ZoneWorldShard,
} from "@ts-drp/sharding";

export type Player = "Alice" | "Bob";

// Public, deterministic demo keys. Both replicas can run the local atomic
// coordinator, which requires both destination signers to issue receipts.
function key(
	signerId: string,
	seed: number
): { signerId: string; secretKey: Uint8Array; publicKey: Uint8Array; author: string } {
	const secretKey = new Uint8Array(32).fill(seed);
	const publicKey = ed25519.getPublicKey(secretKey);
	return { signerId, secretKey, publicKey, author: bytesToHex(publicKey) };
}

export const keys = { Alice: key("Alice", 1), Bob: key("Bob", 2) };
const council = [key("east", 3), key("north", 4), key("west", 5)];
const creator: AuthoritySet = {
	profile: "creator-certified",
	quorum: 1,
	signers: [{ id: "Alice", publicKey: keys.Alice.publicKey }],
};
const quorum: AuthoritySet = {
	profile: "bft-quorum",
	quorum: 2,
	signers: council.map(({ signerId, publicKey }) => ({ id: signerId, publicKey })),
};
const objectId = "guild-1";
const pin = createObjectTrustPin({ objectId, genesisAuthority: creator });

export function certify(epoch: number, revoked: boolean, rotation?: number): GuildStateCert {
	const members: NonNullable<DelegatedChannelState["guildAcl"]>["members"][number][] = [
		{ author: keys.Alice.author, groups: ["admin", "writer"], finalityKey: null },
	];
	if (!revoked) members.push({ author: keys.Bob.author, groups: ["writer"], finalityKey: null });
	members.sort((a, b) => (a.author < b.author ? -1 : 1));
	const { acl, aclDigest } = encodeCanonicalGuildAclSnapshot({
		epoch,
		objectId,
		kind: "drp-v3-latched-acl",
		members,
		permissionless: false,
		version: 2,
	});
	const handoffs = rotation
		? [
				mintAuthorityHandoffLink({
					objectId,
					fromAuthorityEpoch: 0,
					effectiveEpoch: rotation,
					previousAuthority: creator,
					nextAuthority: quorum,
					signers: [keys.Alice],
				}),
			]
		: [];
	const sealCert = mintEpochSealCert({
		objectId,
		epoch,
		aclDigest,
		authority: rotation ? quorum : creator,
		authorityEpoch: rotation ?? 0,
		signers: rotation ? council.slice(0, 2) : [keys.Alice],
		archiveIndexRoot: bytesToHex(EMPTY_MERKLE_ROOT),
		archiveIndexSize: 0,
		cutDigest: canonicalDomainHashHex("grid/guild-cut/v1", { objectId, epoch, aclDigest }),
	});
	return mintGuildStateCert({
		guildObjectId: objectId,
		guildEpoch: epoch,
		authorityChain: { pin, handoffs },
		acl,
		sealCert,
	});
}

export const genesis = certify(0, false);
const initial = createDelegatedChannelState({
	channelObjectId: "raid-chat",
	guildTrustPin: pin,
	initialGuildCert: genesis,
});

export type WorldEvent =
	| { kind: "guild"; cert: GuildStateCert }
	| { kind: "post"; body: string; messageId: string }
	| { kind: "portal" }
	| { kind: "move"; pos: ZonePosition };

export interface WorldState {
	channel: DelegatedChannelState;
	zones: Uint8Array[];
}

function onBoard(pos: ZonePosition): boolean {
	return (
		Number.isSafeInteger(pos?.x) && Number.isSafeInteger(pos?.y) && pos.x >= 0 && pos.x <= 5 && pos.y >= 0 && pos.y <= 4
	);
}

export class World {
	channel = initial;
	zones = [new ZoneWorldShard("town-square"), new ZoneWorldShard("dungeon")];
	private controller = new ZoneCrossingController(key("world", 6));
	status = "Guild ready";

	constructor(
		private readonly ids: [string, string],
		saved?: WorldState
	) {
		if (saved) this.restore(saved);
		else {
			this.zones[0].joinZone("Alice", { x: 1, y: 2, inventoryObjectId: ids[0] });
			this.zones[0].joinZone("Bob", { x: 4, y: 2, inventoryObjectId: ids[1] });
		}
	}

	snapshot(): WorldState {
		return { channel: this.channel, zones: this.zones.map((zone) => zone.serialize()) };
	}

	digest(): string {
		return canonicalDomainHashHex("grid/world/v1", this.snapshot());
	}

	restore(saved: WorldState): void {
		const checked = hydrateDelegatedChannelState(saved.channel);
		if (!checked.ok) throw new Error(checked.reason);
		if (
			!checked.state.latestGuildCert ||
			compareBytes(encodeCanonical(checked.state.config), encodeCanonical(initial.config)) !== 0
		)
			throw new Error("Wrong guild trust root");
		const zones = saved.zones.map((bytes) => ZoneWorldShard.restore(bytes));
		if (zones.length !== 2 || zones[0].zoneObjectId !== "town-square" || zones[1].zoneObjectId !== "dungeon")
			throw new Error("Invalid zones");
		const missing = new Map([
			["Alice", this.ids[0]],
			["Bob", this.ids[1]],
		]);
		for (const zone of zones) {
			assertZoneHoldsNoConservedAssets(zone);
			for (const [player, pos] of zone.playerPositions) {
				if (!onBoard(pos) || missing.get(player) !== pos.inventoryObjectId) throw new Error("Invalid player position");
				missing.delete(player);
			}
		}
		if (missing.size) throw new Error("Missing player");
		this.channel = checked.state;
		this.zones = zones;
	}

	canEnter(player: Player): boolean {
		return (
			!!this.channel.guildAcl && isAuthorAuthorizedByGuildAcl(this.channel.guildAcl, keys[player].author, ["writer"])
		);
	}

	zone(player: Player): ZoneWorldShard {
		const zone = this.zones.find((z) => z.playerPositions.has(player));
		if (!zone) throw new Error("Missing player");
		return zone;
	}

	apply(player: Player, event: WorldEvent): void {
		const author = keys[player].author;
		if (event.kind === "guild" || event.kind === "post") {
			const result =
				event.kind === "guild"
					? advanceChannelGuildCert(this.channel, event.cert)
					: applyChannelOperation(this.channel, author, {
							action: "post-message",
							messageId: event.messageId,
							body: event.body,
						});
			if (result.ok && event.kind === "guild" && player !== "Alice") {
				this.status = "Only Alice can advance the guild";
				return;
			}
			if (result.ok) this.channel = result.state;
			this.status = [player, event.kind, result.ok ? "accepted" : result.reason].join(" · ");
			return;
		}
		if (event.kind === "move" && !onBoard(event.pos)) {
			this.status = player + " · move · out-of-range";
			return;
		}
		const zone = this.zone(player);
		const target = event.kind === "portal" ? this.zones[Number(zone === this.zones[0])] : zone;
		if (target === this.zones[1] && !this.canEnter(player)) {
			this.status = player + " · Dungeon · author-revoked-or-unauthorized";
			return;
		}
		if (event.kind === "move") zone.movePlayer(player, { x: event.pos.x, y: event.pos.y });
		else {
			const receipt = this.controller.crossZone(player, zone, target, { x: player === "Alice" ? 1 : 4, y: 2 });
			if (!this.controller.verify(receipt)) throw new Error("Invalid portal receipt");
		}
		this.status = player + " · " + target.zoneObjectId;
	}

	audit(): number {
		let assets = 0;
		for (const zone of this.zones) {
			assertZoneHoldsNoConservedAssets(zone);
			for (const entries of [zone.playerPositions, zone.worldEntities]) {
				for (const position of entries.values()) {
					if ("assetId" in position) assets++;
				}
			}
		}
		return assets;
	}
}
