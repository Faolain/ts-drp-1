import { ed25519 } from "@noble/curves/ed25519.js";
import { decodeCanonical, deepCloneCanonical, encodeCanonical } from "@ts-drp/canonical";

import type { SignerKeyMaterial } from "./authority-chain.js";
import { isValidIdentifier, isValidObjectId, signDomainPayload, verifyDomainPayload } from "./crypto.js";

const HANDOFF = "ts-drp/zone-crossing/v1";

export interface ZonePosition {
	readonly x: number;
	readonly y: number;
}
export interface PlayerPosition extends ZonePosition {
	readonly inventoryObjectId: string;
}
export interface ZoneCrossingReceipt {
	readonly playerId: string;
	readonly inventoryObjectId: string;
	readonly fromZoneId: string;
	readonly toZoneId: string;
	readonly fromEpoch: number;
	readonly toEpoch: number;
	readonly targetPos: ZonePosition;
	readonly signerId: string;
	readonly signature: Uint8Array;
}

function exactFields(value: object, fields: readonly string[]): void {
	if (Reflect.ownKeys(value).length !== fields.length || !fields.every((field) => Object.hasOwn(value, field))) {
		throw new TypeError("zone state accepts only spatial fields");
	}
}

function spatial(pos: ZonePosition): ZonePosition {
	exactFields(pos, ["x", "y"]);
	const { x, y } = pos;
	if (!Number.isSafeInteger(x) || !Number.isSafeInteger(y)) throw new TypeError("invalid position");
	return { x, y };
}

function presence(pos: PlayerPosition): PlayerPosition {
	exactFields(pos, ["x", "y", "inventoryObjectId"]);
	const { x, y, inventoryObjectId } = pos;
	if (typeof inventoryObjectId !== "string" || !/^player-inventory:[0-9a-f]{32}$/u.test(inventoryObjectId)) {
		throw new TypeError("invalid inventory pointer");
	}
	return { ...spatial({ x, y }), inventoryObjectId };
}

function checkId(id: string): void {
	if (!isValidIdentifier(id)) throw new TypeError("invalid spatial identifier");
}

interface ZoneSnapshot {
	zoneObjectId: string;
	zoneEpoch: number;
	playerPositions: [string, PlayerPosition][];
	worldEntities: [string, ZonePosition][];
}

/** Only detached views escape. Even untyped callers cannot add an ownership field to a stored position. */
export class ZoneWorldShard {
	readonly #id: string;
	#epoch = 0;
	#players = new Map<string, PlayerPosition>();
	#entities = new Map<string, ZonePosition>();

	constructor(zoneObjectId: string) {
		if (!isValidObjectId(zoneObjectId)) throw new TypeError("invalid zone object id");
		this.#id = zoneObjectId;
		Object.preventExtensions(this);
	}

	get zoneObjectId(): string {
		return this.#id;
	}
	get zoneEpoch(): number {
		return this.#epoch;
	}
	get playerPositions(): ReadonlyMap<string, PlayerPosition> {
		return new Map(this.#players);
	}
	get worldEntities(): ReadonlyMap<string, ZonePosition> {
		return new Map(this.#entities);
	}

	joinZone(playerId: string, pos: PlayerPosition): void {
		checkId(playerId);
		const entry = Object.freeze(presence(pos));
		if (this.#players.has(playerId)) throw new Error("player already present");
		this.#players.set(playerId, entry);
		this.#epoch++;
	}

	movePlayer(playerId: string, target: ZonePosition): void {
		const position = spatial(target);
		const previous = this.#players.get(playerId);
		if (!previous) throw new Error("player absent");
		this.#players.set(playerId, Object.freeze({ ...position, inventoryObjectId: previous.inventoryObjectId }));
		this.#epoch++;
	}

	leaveZone(playerId: string): void {
		if (!this.#players.delete(playerId)) throw new Error("player absent");
		this.#epoch++;
	}

	addEntity(entityId: string, pos: ZonePosition): void {
		checkId(entityId);
		this.#entities.set(entityId, Object.freeze(spatial(pos)));
		this.#epoch++;
	}

	serialize(): Uint8Array {
		return encodeCanonical({
			zoneObjectId: this.#id,
			zoneEpoch: this.#epoch,
			playerPositions: [...this.#players],
			worldEntities: [...this.#entities],
		});
	}

	static restore(bytes: Uint8Array): ZoneWorldShard {
		const snapshot = decodeCanonical(bytes) as ZoneSnapshot;
		exactFields(snapshot, ["zoneObjectId", "zoneEpoch", "playerPositions", "worldEntities"]);
		const zone = new ZoneWorldShard(snapshot.zoneObjectId);
		for (const [id, p] of snapshot.playerPositions) zone.joinZone(id, p);
		for (const [id, p] of snapshot.worldEntities) zone.addEntity(id, p);
		if (!Number.isSafeInteger(snapshot.zoneEpoch) || snapshot.zoneEpoch < zone.#epoch)
			throw new Error("invalid zone epoch");
		zone.#epoch = snapshot.zoneEpoch;
		return zone;
	}
}

export function assertZoneHoldsNoConservedAssets(zone: ZoneWorldShard): void {
	exactFields(zone, []);
	for (const [id, p] of zone.playerPositions) {
		checkId(id);
		presence(p);
	}
	for (const [id, p] of zone.worldEntities) {
		checkId(id);
		spatial(p);
	}
}

/** A prepared handoff is safe to checkpoint. Its two epoch preconditions prevent stale delivery. */
export class ZoneCrossingController {
	readonly #signer: SignerKeyMaterial;
	readonly #publicKey: Uint8Array;
	readonly #receipts: ZoneCrossingReceipt[] = [];

	constructor({ signerId, secretKey }: SignerKeyMaterial) {
		checkId(signerId);
		this.#signer = { signerId, secretKey: new Uint8Array(secretKey) };
		this.#publicKey = ed25519.getPublicKey(secretKey);
	}

	get receipts(): readonly ZoneCrossingReceipt[] {
		return deepCloneCanonical(this.#receipts);
	}

	prepare(playerId: string, from: ZoneWorldShard, to: ZoneWorldShard, targetPos: ZonePosition): ZoneCrossingReceipt {
		const player = from.playerPositions.get(playerId);
		if (!player || from.zoneObjectId === to.zoneObjectId || to.playerPositions.has(playerId))
			throw new Error("invalid zone handoff");
		const payload = {
			playerId,
			inventoryObjectId: player.inventoryObjectId,
			fromZoneId: from.zoneObjectId,
			toZoneId: to.zoneObjectId,
			fromEpoch: from.zoneEpoch,
			toEpoch: to.zoneEpoch,
			targetPos: spatial(targetPos),
			signerId: this.#signer.signerId,
		};
		return { ...payload, signature: signDomainPayload(HANDOFF, payload, this.#signer.secretKey) };
	}

	verify({ signature, ...payload }: ZoneCrossingReceipt): boolean {
		return (
			payload.signerId === this.#signer.signerId && verifyDomainPayload(HANDOFF, payload, signature, this.#publicKey)
		);
	}

	handoffPlayerToZone(receipt: ZoneCrossingReceipt, from: ZoneWorldShard, to: ZoneWorldShard): void {
		const handoff = deepCloneCanonical(receipt);
		assertZoneHoldsNoConservedAssets(from);
		assertZoneHoldsNoConservedAssets(to);
		if (
			!this.verify(handoff) ||
			handoff.fromZoneId !== from.zoneObjectId ||
			handoff.toZoneId !== to.zoneObjectId ||
			from.zoneObjectId === to.zoneObjectId ||
			from.zoneEpoch !== handoff.fromEpoch ||
			to.zoneEpoch !== handoff.toEpoch ||
			from.playerPositions.get(handoff.playerId)?.inventoryObjectId !== handoff.inventoryObjectId
		)
			throw new Error("invalid or stale handoff");
		// Join validates before writing. The checked source removal cannot fail in this synchronous section.
		to.joinZone(handoff.playerId, { ...spatial(handoff.targetPos), inventoryObjectId: handoff.inventoryObjectId });
		from.leaveZone(handoff.playerId);
		this.#receipts.push(handoff);
	}

	crossZone(playerId: string, from: ZoneWorldShard, to: ZoneWorldShard, targetPos: ZonePosition): ZoneCrossingReceipt {
		const receipt = this.prepare(playerId, from, to, targetPos);
		this.handoffPlayerToZone(receipt, from, to);
		return receipt;
	}
}
