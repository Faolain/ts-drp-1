import {
	createAoiProjectionReceiver,
	createAoiProjectionSender,
	createEphemeralChannel,
	decodeEntityDeltaBatch,
	type DeliveredEphemeralFrame,
	encodeEntityDeltaBatch,
	EPHEMERAL_COMPACT_WIRE_VERSION,
	type EphemeralAuthorityContextInput,
	type EphemeralChannel,
	type EphemeralChannelOptions,
	type EphemeralIngress,
	inspectEphemeralDeliveryClass,
	selectAoiEntityDeltas,
} from "@ts-drp/ephemeral";
import { createV3RoomEphemeralManager } from "@ts-drp/example-v3-room";
import type { DRPNode } from "@ts-drp/node";
import { describe, expect, it } from "vitest";

import { ZONE_EPHEMERAL_OPTIONS, ZONE_INVITED_MEMBER_LIMIT } from "../examples/grid/src/v3-zone.js";
import {
	ARENA_POSE_FRAME_BYTES,
	ARENA_PULSE_FRAME_BYTES,
	decodeArenaEphemeralFrame,
	encodeArenaPose,
	encodeArenaPulse,
} from "../examples/threejs-arena/src/arena-codec.js";
import { ARENA_EPHEMERAL_OPTIONS, createArenaRoom } from "../examples/threejs-arena/src/arena-room.js";

const COMPACT_FLAG_HAS_PREV = 0x04;
const TRANSPORT_MTU_BYTES = 1_200;

interface CapturedWireFrame {
	readonly from: string;
	readonly to: string;
	readonly bytes: Uint8Array;
}

interface AuthorityMesh {
	readonly sent: CapturedWireFrame[];
	readonly authorities: Map<string, EphemeralAuthorityContextInput>;
	openChannel(peerId: string, options: EphemeralChannelOptions): EphemeralChannel;
	openRoomSession(peerId: string): {
		readonly objectId: string;
		authority(): EphemeralAuthorityContextInput | null;
		openEphemeral(options: EphemeralChannelOptions): EphemeralChannel;
	};
}

function required<T>(value: T | undefined, label: string): T {
	if (value === undefined) throw new Error(`missing expected ${label}`);
	return value;
}

function makeAuthority(objectId: string, epoch: number): EphemeralAuthorityContextInput {
	const hexEpoch = epoch.toString(16).padStart(2, "0");
	return Object.freeze({
		aclDigest: `${hexEpoch}${"a".repeat(62)}`,
		anchorDigest: `${hexEpoch}${"b".repeat(62)}`,
		epoch,
		objectId,
	});
}

function createAuthorityMesh(objectId: string, peerIds: readonly string[]): AuthorityMesh {
	const roster = new Map<string, string>(
		peerIds.map((peerId, index) => [peerId, (index + 1).toString(16).padStart(64, "0")])
	);
	const authorities = new Map<string, EphemeralAuthorityContextInput>(
		peerIds.map((peerId) => [peerId, makeAuthority(objectId, 0)])
	);
	const listeners = new Map<string, (ingress: EphemeralIngress) => void>();
	const sent: CapturedWireFrame[] = [];

	const openChannel = (peerId: string, options: EphemeralChannelOptions): EphemeralChannel => {
		return createEphemeralChannel(
			{
				authorForPeer: (peer: string) => roster.get(peer),
				authorizedPeers: () => peerIds.filter((other) => other !== peerId).sort(),
				currentAuthority: () => authorities.get(peerId),
				isAuthorized: (sender: string) => roster.has(sender),
				isCurrentWriter: (author: string) => [...roster.values()].includes(author),
				localPeerId: peerId,
				maxEnvelopeBytes: () => TRANSPORT_MTU_BYTES,
				onMessage: (listener: (ingress: EphemeralIngress) => void) => {
					listeners.set(peerId, listener);
					return (): boolean => listeners.delete(peerId);
				},
				onPeerDisconnect: () => (): undefined => undefined,
				send: (input: { bytes: Uint8Array; recipients: "all" | readonly string[] }) => {
					const targets =
						input.recipients === "all" ? peerIds.filter((other) => other !== peerId) : [...input.recipients];
					for (const to of targets) {
						const wireCopy = input.bytes.slice();
						sent.push(Object.freeze({ from: peerId, to, bytes: wireCopy }));
						listeners.get(to)?.({ bytes: wireCopy.slice(), sender: peerId });
					}
					return Promise.resolve(targets.length > 0);
				},
			} as Parameters<typeof createEphemeralChannel>[0],
			options
		);
	};

	return {
		authorities,
		sent,
		openChannel,
		openRoomSession(peerId: string): ReturnType<AuthorityMesh["openRoomSession"]> {
			let active: EphemeralChannel | undefined;
			return {
				objectId,
				authority: (): EphemeralAuthorityContextInput | null => authorities.get(peerId) ?? null,
				openEphemeral: (options: EphemeralChannelOptions): EphemeralChannel => {
					active ??= openChannel(peerId, options);
					return active;
				},
			};
		},
	};
}

describe("Compact ephemeral wireVersion: 4 in examples/grid and examples/threejs-arena", () => {
	it("configures ZONE_EPHEMERAL_OPTIONS, ARENA_EPHEMERAL_OPTIONS, and createArenaRoom with wireVersion: 4", async () => {
		expect(Object.isFrozen(ZONE_EPHEMERAL_OPTIONS)).toBe(true);
		expect(ZONE_EPHEMERAL_OPTIONS.wireVersion).toBe(EPHEMERAL_COMPACT_WIRE_VERSION);
		expect(Object.isFrozen(ARENA_EPHEMERAL_OPTIONS)).toBe(true);
		expect(ARENA_EPHEMERAL_OPTIONS.wireVersion).toBe(EPHEMERAL_COMPACT_WIRE_VERSION);

		const fakeNode = {
			ephemeralUnreliableWebRtcSnapshot: () => undefined,
			keychain: { localAuthorId: "a".repeat(64) },
			networkNode: { peerId: "12D3KooWArenaRoomTelemetryTest" },
		} as unknown as DRPNode;
		const arena = createArenaRoom(fakeNode, () => undefined);
		try {
			expect(arena.snapshot().ephemeral.wireVersion).toBe(EPHEMERAL_COMPACT_WIRE_VERSION);
			const observedOptions: EphemeralChannelOptions[] = [];
			const mesh = createAuthorityMesh("12D3KooWArenaRoomTelemetryTest:room", [
				"12D3KooWArenaRoomTelemetryTest",
				"12D3KooWArenaPeer",
			]);
			const session = mesh.openRoomSession("12D3KooWArenaRoomTelemetryTest");
			arena.ephemeralManager.openEphemeralChannel({
				...session,
				openEphemeral: (options: EphemeralChannelOptions) => {
					observedOptions.push(options);
					return session.openEphemeral(options);
				},
			});
			expect(observedOptions).toHaveLength(1);
			expect(observedOptions[0]?.wireVersion).toBe(EPHEMERAL_COMPACT_WIRE_VERSION);

			const pose = encodeArenaPose({
				seq: 1,
				sentAtMs: 1_700_000_000_000,
				x: 0,
				y: 1,
				z: 0,
				yaw: 0,
				pitch: 0,
				vx: 0,
				vy: 0,
				vz: 0,
				grounded: true,
				sprinting: false,
				colorIndex: 0,
			});
			expect(
				await arena.ephemeralManager.publishEphemeral({
					class: "unreliable-sequenced",
					key: "pose",
					payload: pose,
				})
			).toBe(true);
			expect(mesh.sent).toHaveLength(1);
			expect(required(mesh.sent[0], "arena room frame").bytes[0]).toBe(EPHEMERAL_COMPACT_WIRE_VERSION);
			expect(required(mesh.sent[0], "arena room frame").bytes.byteLength).toBe(83);
		} finally {
			await arena.close();
		}
	});

	it("streams examples/threejs-arena 3D poses and pulse tracers over compact v4 frames with verified size reduction, rollover, and v3 interop", async () => {
		const arenaObjectId = "12D3KooWArenaCreator:arena-v4-room";
		const creatorId = "12D3KooWArenaCreator";
		const memberId = "12D3KooWArenaMember";
		const legacyPeerId = "12D3KooWArenaLegacyV3";
		const mesh = createAuthorityMesh(arenaObjectId, [creatorId, memberId, legacyPeerId]);

		const creatorMgr = createV3RoomEphemeralManager({ options: ARENA_EPHEMERAL_OPTIONS });
		const memberMgr = createV3RoomEphemeralManager({ options: ARENA_EPHEMERAL_OPTIONS });
		const legacyV3Options: EphemeralChannelOptions = Object.freeze({
			...ARENA_EPHEMERAL_OPTIONS,
			wireVersion: 3 as const,
		});
		const legacyMgr = createV3RoomEphemeralManager({ options: legacyV3Options });

		const memberDelivered: DeliveredEphemeralFrame[] = [];
		const legacyDelivered: DeliveredEphemeralFrame[] = [];
		const creatorDelivered: DeliveredEphemeralFrame[] = [];

		creatorMgr.openEphemeralChannel(mesh.openRoomSession(creatorId));
		memberMgr.openEphemeralChannel(mesh.openRoomSession(memberId));
		legacyMgr.openEphemeralChannel(mesh.openRoomSession(legacyPeerId));

		const unsubCreator = creatorMgr.subscribeEphemeral((frame) => creatorDelivered.push(frame));
		const unsubMember = memberMgr.subscribeEphemeral((frame) => memberDelivered.push(frame));
		const unsubLegacy = legacyMgr.subscribeEphemeral((frame) => legacyDelivered.push(frame));

		try {
			const posePayload = encodeArenaPose({
				seq: 1,
				sentAtMs: 1_700_000_000_000,
				x: 2.5,
				y: 1.25,
				z: -3.5,
				yaw: 0.75,
				pitch: -0.25,
				vx: 1.2,
				vy: 0,
				vz: -0.8,
				grounded: true,
				sprinting: false,
				colorIndex: 3,
			});
			expect(posePayload.byteLength).toBe(ARENA_POSE_FRAME_BYTES);

			const pulsePayload = encodeArenaPulse({
				seq: 1,
				sentAtMs: 1_700_000_000_050,
				originX: 2.5,
				originY: 2.0,
				originZ: -3.5,
				hitX: 5.0,
				hitY: 1.5,
				hitZ: 1.0,
				colorIndex: 3,
				power: 2.5,
				durationMs: 320,
			});
			expect(pulsePayload.byteLength).toBe(ARENA_PULSE_FRAME_BYTES);

			// 1. Steady-state 42 B 3D pose: v4 = 83 B vs v3 = 135 B (-52 B / -38.5%)
			expect(
				await creatorMgr.publishEphemeral({
					class: "unreliable-sequenced",
					key: "pose",
					payload: posePayload,
				})
			).toBe(true);
			const v4PoseWire = required(
				mesh.sent.findLast((frame) => frame.from === creatorId && frame.to === memberId),
				"v4 arena pose wire frame"
			).bytes;
			expect(v4PoseWire[0]).toBe(EPHEMERAL_COMPACT_WIRE_VERSION);
			expect(inspectEphemeralDeliveryClass(v4PoseWire)).toBe("unreliable-sequenced");
			expect(v4PoseWire.byteLength).toBe(83);

			// Compare against legacy v3 sending the identical 42 B pose payload
			expect(
				await legacyMgr.publishEphemeral({
					class: "unreliable-sequenced",
					key: "pose",
					payload: posePayload,
				})
			).toBe(true);
			const v3PoseWire = required(
				mesh.sent.findLast((frame) => frame.from === legacyPeerId && frame.to === creatorId),
				"v3 arena pose wire frame"
			).bytes;
			expect(v3PoseWire[0]).toBe(2);
			expect(v3PoseWire.byteLength).toBe(135);
			expect(v3PoseWire.byteLength - v4PoseWire.byteLength).toBe(52);

			// Both v4 member and legacy v3 peer decode Creator's compact v4 pose cleanly; v4 Creator decodes v3 pose cleanly
			const memberPose = decodeArenaEphemeralFrame(required(memberDelivered.at(-1), "member pose").payload);
			const legacyPose = decodeArenaEphemeralFrame(required(legacyDelivered.at(-1), "legacy pose").payload);
			const creatorFromLegacyPose = decodeArenaEphemeralFrame(
				required(creatorDelivered.at(-1), "creator from legacy pose").payload
			);
			expect(memberPose).toMatchObject({ kind: "pose", seq: 1, x: 2.5, y: 1.25, z: -3.5, colorIndex: 3 });
			expect(legacyPose).toEqual(memberPose);
			expect(creatorFromLegacyPose).toEqual(memberPose);

			// 2. Steady-state 46 B 3D pulse tracer: v4 = 81 B vs v3 = 135 B (-54 B / -40.0%)
			expect(
				await creatorMgr.publishEphemeral({
					class: "unreliable-unordered",
					key: null,
					payload: pulsePayload,
				})
			).toBe(true);
			const v4PulseWire = required(
				mesh.sent.findLast((frame) => frame.from === creatorId && frame.to === memberId),
				"v4 arena pulse wire frame"
			).bytes;
			expect(v4PulseWire[0]).toBe(EPHEMERAL_COMPACT_WIRE_VERSION);
			expect(inspectEphemeralDeliveryClass(v4PulseWire)).toBe("unreliable-unordered");
			expect(v4PulseWire.byteLength).toBe(81);

			expect(
				await legacyMgr.publishEphemeral({
					class: "unreliable-unordered",
					key: null,
					payload: pulsePayload,
				})
			).toBe(true);
			const v3PulseWire = required(
				mesh.sent.findLast((frame) => frame.from === legacyPeerId && frame.to === creatorId),
				"v3 arena pulse wire frame"
			).bytes;
			expect(v3PulseWire[0]).toBe(2);
			expect(v3PulseWire.byteLength).toBe(135);
			expect(v3PulseWire.byteLength - v4PulseWire.byteLength).toBe(54);

			const memberPulse = decodeArenaEphemeralFrame(required(memberDelivered.at(-1), "member pulse").payload);
			expect(memberPulse).toMatchObject({ kind: "pulse", seq: 1, originX: 2.5, hitX: 5.0, colorIndex: 3 });

			// 3. Epoch rollover continuity: Creator & legacy advance to epoch 1 while Member is still at epoch 0
			mesh.authorities.set(creatorId, makeAuthority(arenaObjectId, 1));
			mesh.authorities.set(legacyPeerId, makeAuthority(arenaObjectId, 1));
			const beforeRolloverCount = memberDelivered.length;

			const rolloverPose = encodeArenaPose({
				seq: 2,
				sentAtMs: 1_700_000_000_100,
				x: 3.0,
				y: 1.5,
				z: -2.0,
				yaw: 0.9,
				pitch: 0.1,
				vx: 0.5,
				vy: 0,
				vz: 0.5,
				grounded: true,
				sprinting: true,
				colorIndex: 3,
			});
			expect(
				await creatorMgr.publishEphemeral({
					class: "unreliable-sequenced",
					key: "pose",
					payload: rolloverPose,
				})
			).toBe(true);
			const v4RolloverPoseWire = required(
				mesh.sent.findLast((frame) => frame.from === creatorId && frame.to === memberId),
				"v4 rollover pose wire frame"
			).bytes;
			expect(v4RolloverPoseWire[0]).toBe(EPHEMERAL_COMPACT_WIRE_VERSION);
			expect((required(v4RolloverPoseWire[1], "flags") & COMPACT_FLAG_HAS_PREV) !== 0).toBe(true);
			expect(v4RolloverPoseWire.byteLength).toBe(115);

			expect(
				await legacyMgr.publishEphemeral({
					class: "unreliable-sequenced",
					key: "pose",
					payload: rolloverPose,
				})
			).toBe(true);
			const v3RolloverPoseWire = required(
				mesh.sent.findLast((frame) => frame.from === legacyPeerId && frame.to === memberId),
				"v3 rollover pose wire frame"
			).bytes;
			expect(v3RolloverPoseWire[0]).toBe(3);
			expect(v3RolloverPoseWire.byteLength).toBe(199);
			expect(v3RolloverPoseWire.byteLength - v4RolloverPoseWire.byteLength).toBe(84);

			// Zero-drop delivery across epoch rollover
			expect(memberDelivered.length).toBe(beforeRolloverCount + 2);
			expect(
				decodeArenaEphemeralFrame(required(memberDelivered.at(-2), "v4 rollover delivered").payload)
			).toMatchObject({ kind: "pose", seq: 2, x: 3.0, sprinting: true });
		} finally {
			unsubCreator();
			unsubMember();
			unsubLegacy();
			creatorMgr.close();
			memberMgr.close();
			legacyMgr.close();
		}
	});

	it("delivers every Grid player's moves to every other in a full zone, before and after an epoch change", async () => {
		const objectId = "full-grid-zone";
		const peerIds = Array.from({ length: ZONE_INVITED_MEMBER_LIMIT + 1 }, (_, index) => `player-${String(index)}`);
		const mesh = createAuthorityMesh(objectId, peerIds);
		const seen = new Map(peerIds.map((peerId) => [peerId, new Map<string, number>()]));
		const channels = peerIds.map((peerId) => {
			const channel = mesh.openChannel(peerId, ZONE_EPHEMERAL_OPTIONS);
			channel.subscribe(({ payload, sender }) => {
				seen.get(peerId)?.set(sender, required(decodeEntityDeltaBatch(payload)[0], "position").x);
			});
			return channel;
		});
		try {
			for (const epoch of [0, 1, 2]) {
				// Players install the next epoch one after another, and all move after each installation.
				for (const [installed, installing] of peerIds.entries()) {
					mesh.authorities.set(installing, makeAuthority(objectId, epoch));
					const x = epoch * peerIds.length + installed;
					for (const [index, channel] of channels.entries()) {
						const payload = encodeEntityDeltaBatch([{ entityId: 0, sequence: x + 1, x, y: 0 }]);
						expect(await channel.publish({ class: "unreliable-sequenced", key: peerIds[index], payload })).toBe(true);
					}
					for (const peerId of peerIds) {
						const others = peerIds.filter((other) => other !== peerId);
						expect(seen.get(peerId)).toEqual(new Map(others.map((other) => [other, x])));
					}
				}
			}
			for (const channel of channels) expect(channel.stats()).toMatchObject({ overLimit: 0, rateLimited: 0 });
		} finally {
			for (const channel of channels) channel.close();
		}
	});

	it("streams examples/grid movement deltas and 32-entity AOI projections over compact v4 frames with verified size reduction, maxEnvelopeBytes headroom, and rollover", async () => {
		const gridObjectId = "12D3KooWGridCreatorPeerId000000000000000000000000001:grid-v4-zone";
		// Realistic 52-byte Ed25519 libp2p PeerId keys (matching Grid's move() key: localPeerId)
		const creatorPeerId = "12D3KooWGridCreatorPeerId000000000000000000000000001";
		const observerPeerId = "12D3KooWGridObserverPeerId00000000000000000000000002";
		const legacyPeerId = "12D3KooWGridLegacyV3PeerId00000000000000000000000003";
		expect(creatorPeerId.length).toBe(52);
		expect(observerPeerId.length).toBe(52);

		const mesh = createAuthorityMesh(gridObjectId, [creatorPeerId, observerPeerId, legacyPeerId]);
		const creatorCh = mesh.openChannel(creatorPeerId, ZONE_EPHEMERAL_OPTIONS);
		const observerCh = mesh.openChannel(observerPeerId, ZONE_EPHEMERAL_OPTIONS);
		const legacyCh = mesh.openChannel(
			legacyPeerId,
			Object.freeze({ ...ZONE_EPHEMERAL_OPTIONS, wireVersion: 3 as const })
		);

		const observerDelivered: DeliveredEphemeralFrame[] = [];
		const legacyDelivered: DeliveredEphemeralFrame[] = [];
		const unsubObserver = observerCh.subscribe((frame) => observerDelivered.push(frame));
		const unsubLegacy = legacyCh.subscribe((frame) => legacyDelivered.push(frame));

		try {
			// v4 increases maxEnvelopeBytes("unreliable-unordered") by exactly +54 B vs v3
			const v4MaxUnordered = required(creatorCh.maxEnvelopeBytes?.("unreliable-unordered"), "v4 maxEnvelopeBytes");
			const v3MaxUnordered = required(legacyCh.maxEnvelopeBytes?.("unreliable-unordered"), "v3 maxEnvelopeBytes");
			expect(v4MaxUnordered).toBe(TRANSPORT_MTU_BYTES - 35);
			expect(v3MaxUnordered).toBe(TRANSPORT_MTU_BYTES - 89);
			expect(v4MaxUnordered - v3MaxUnordered).toBe(54);

			// 1. Grid movement (unreliable-sequenced, key = 52 B PeerId, payload = 18 B entity delta)
			const movePayload = encodeEntityDeltaBatch([{ entityId: 0, sequence: 1, x: 14, y: -6 }]);
			expect(movePayload.byteLength).toBe(18);

			expect(
				await creatorCh.publish({
					class: "unreliable-sequenced",
					key: creatorPeerId,
					payload: movePayload,
				})
			).toBe(true);
			const v4MoveWire = required(
				mesh.sent.findLast((frame) => frame.from === creatorPeerId && frame.to === observerPeerId),
				"v4 grid move wire frame"
			).bytes;
			expect(v4MoveWire[0]).toBe(EPHEMERAL_COMPACT_WIRE_VERSION);
			expect(inspectEphemeralDeliveryClass(v4MoveWire)).toBe("unreliable-sequenced");
			expect(v4MoveWire.byteLength).toBe(107);

			expect(
				await legacyCh.publish({
					class: "unreliable-sequenced",
					key: legacyPeerId,
					payload: movePayload,
				})
			).toBe(true);
			const v3MoveWire = required(
				mesh.sent.findLast((frame) => frame.from === legacyPeerId && frame.to === observerPeerId),
				"v3 grid move wire frame"
			).bytes;
			expect(v3MoveWire[0]).toBe(2);
			expect(v3MoveWire.byteLength).toBe(159);
			expect(v3MoveWire.byteLength - v4MoveWire.byteLength).toBe(52);

			// Decoded identically on both v4 observer and legacy v3 peer
			expect(decodeEntityDeltaBatch(required(observerDelivered.at(-2), "v4 grid move delivered").payload)).toEqual([
				{ entityId: 0, sequence: 1, x: 14, y: -6 },
			]);
			expect(decodeEntityDeltaBatch(required(legacyDelivered.at(-1), "legacy grid move delivered").payload)).toEqual([
				{ entityId: 0, sequence: 1, x: 14, y: -6 },
			]);

			// 2. Grid targeted 32-entity AOI projection (unreliable-unordered, key = null, 569 B payload)
			const selectedEntities = selectAoiEntityDeltas({
				entities: Array.from({ length: 64 }, (_, index) => ({
					entityId: index + 1,
					sequence: 1,
					x: index,
					y: 0,
				})),
				maxEntities: 32,
				observerX: 0,
				observerY: 0,
				radius: 128,
			});
			const generation = required(creatorCh.authorityGeneration?.(), "authority generation");
			const aoiSender = createAoiProjectionSender({ generation, maxPayloadBytes: v4MaxUnordered });
			const aoiPackets = aoiSender.encode({ entities: selectedEntities, sequence: 0 });
			expect(aoiPackets).toHaveLength(1);
			const aoiPayload = required(aoiPackets[0], "aoi packet");
			expect(aoiPayload.byteLength).toBe(25 + 32 * 17);

			expect(
				await creatorCh.publishTo([observerPeerId], {
					class: "unreliable-unordered",
					key: null,
					payload: aoiPayload,
				})
			).toBe(true);
			const v4AoiWire = required(
				mesh.sent.findLast((frame) => frame.from === creatorPeerId && frame.to === observerPeerId),
				"v4 aoi wire frame"
			).bytes;
			expect(v4AoiWire[0]).toBe(EPHEMERAL_COMPACT_WIRE_VERSION);
			expect(inspectEphemeralDeliveryClass(v4AoiWire)).toBe("unreliable-unordered");
			// 35 B compact v4 header + 569 B AOI payload = 604 B (vs 658 B in v3; +33 B route header = 637 B vs 691 B)
			expect(v4AoiWire.byteLength).toBe(604);

			expect(
				await legacyCh.publishTo([observerPeerId], {
					class: "unreliable-unordered",
					key: null,
					payload: aoiPayload,
				})
			).toBe(true);
			const v3AoiWire = required(
				mesh.sent.findLast((frame) => frame.from === legacyPeerId && frame.to === observerPeerId),
				"v3 aoi wire frame"
			).bytes;
			expect(v3AoiWire[0]).toBe(2);
			expect(v3AoiWire.byteLength).toBe(658);
			expect(v3AoiWire.byteLength - v4AoiWire.byteLength).toBe(54);

			// Verify AOI receiver ingests the v4-delivered packet cleanly
			const aoiReceiver = createAoiProjectionReceiver({ authorityGeneration: generation });
			const deliveredAoi = required(observerDelivered.at(-2), "v4 delivered aoi frame");
			expect(
				aoiReceiver.ingest({
					authorityGeneration: generation,
					bytes: deliveredAoi.payload,
					receivedAtMs: 1_000,
				})
			).toBe(true);
			expect(aoiReceiver.snapshot().entities).toHaveLength(32);

			// 3. Epoch rollover movement frame: v4 = 139 B vs v3 = 223 B (-84 B / -37.7%)
			mesh.authorities.set(creatorPeerId, makeAuthority(gridObjectId, 1));
			mesh.authorities.set(legacyPeerId, makeAuthority(gridObjectId, 1));
			const move2Payload = encodeEntityDeltaBatch([{ entityId: 0, sequence: 2, x: 15, y: -5 }]);
			expect(
				await creatorCh.publish({
					class: "unreliable-sequenced",
					key: creatorPeerId,
					payload: move2Payload,
				})
			).toBe(true);
			const v4RolloverMoveWire = required(
				mesh.sent.findLast((frame) => frame.from === creatorPeerId && frame.to === observerPeerId),
				"v4 rollover grid move"
			).bytes;
			expect(v4RolloverMoveWire[0]).toBe(EPHEMERAL_COMPACT_WIRE_VERSION);
			expect((required(v4RolloverMoveWire[1], "flags") & COMPACT_FLAG_HAS_PREV) !== 0).toBe(true);
			expect(v4RolloverMoveWire.byteLength).toBe(139);

			expect(
				await legacyCh.publish({
					class: "unreliable-sequenced",
					key: legacyPeerId,
					payload: move2Payload,
				})
			).toBe(true);
			const v3RolloverMoveWire = required(
				mesh.sent.findLast((frame) => frame.from === legacyPeerId && frame.to === observerPeerId),
				"v3 rollover grid move"
			).bytes;
			expect(v3RolloverMoveWire[0]).toBe(3);
			expect(v3RolloverMoveWire.byteLength).toBe(223);
			expect(v3RolloverMoveWire.byteLength - v4RolloverMoveWire.byteLength).toBe(84);
		} finally {
			unsubObserver();
			unsubLegacy();
			creatorCh.close();
			observerCh.close();
			legacyCh.close();
		}
	});
});
