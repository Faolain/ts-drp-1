/* eslint-disable @typescript-eslint/explicit-function-return-type -- Local test helpers keep their inferred shapes. */
// Shared constants and helpers of tests/track-aa-creator-delivery-repair-proof.part*.test.ts: the suite is split
// into part files (tests moved unchanged) so each fits one 10-minute Test Packages shard (row 271). The console
// recorder and the live-plane registry are vi.hoisted / vi.mock state, which Vitest hoists per test file, so each
// part keeps them and the two helpers that read the registry (planeCensus, settled).

import { type DRPNetworkNode, type Message, MessageType, V3Envelope } from "@ts-drp/types";

import { type CreatorDeliveryRoom, envelopeMessage, type Profile, ROOM_PARAMETERS } from "./creator-delivery-room.js";
import { type OpenedPeer } from "./scenario.js";
import { required } from "../track-m/room-retention-fixture.js";

export const TEST_TIMEOUT = 240_000;
export const HISTORY_REQUEST = new TextEncoder().encode("ts-drp-room-history-request-v1");
export const PROFILES: readonly Profile[] = (process.env.TRACK_AA_PROFILES?.split(",") as Profile[] | undefined) ?? [
	"shipped",
	"settlement",
];
// The plane's census once nothing is queued, held or waiting for a repair signal.
export const SETTLED = {
	admittedInputJobs: 0,
	admittedInputBytes: 0,
	admittedGossipQueueJobs: 0,
	admittedGossipQueueBytes: 0,
	pendingIngress: 0,
	pendingIngressBytes: 0,
	deliveryRepairWake: 0,
};

// HISTORY_REQUEST alone, or followed by a NUL and the requester's plane summary (track 51 f).
/**
 *
 * @param message
 */
export const isHistoryRequest = (message: Message) =>
	message.type === MessageType.MESSAGE_TYPE_CUSTOM &&
	(message.data.byteLength === HISTORY_REQUEST.byteLength || message.data[HISTORY_REQUEST.byteLength] === 0) &&
	HISTORY_REQUEST.every((byte, index) => message.data[index] === byte);

/**
 * The creator's direct HISTORY_REQUESTs, by recipient and send time.
 * @param fixture - The room.
 * @param creatorPeer - The creator's transport identity.
 * @returns How many requests went to a peer at or after a time.
 */
export function creatorRequests(fixture: CreatorDeliveryRoom, creatorPeer: string) {
	const requests: { to: string; at: number }[] = [];
	fixture.network.observe(({ kind, from, to, message }) => {
		if (kind === "direct" && from === creatorPeer && isHistoryRequest(message)) requests.push({ to, at: Date.now() });
	});
	return (peer: string, since = 0) => requests.filter((request) => request.to === peer && request.at >= since).length;
}

/**
 *
 * @param fixture
 * @param peer
 */
export function repairCensus(fixture: CreatorDeliveryRoom, peer: OpenedPeer) {
	return required(peer.adapter.readDeliveryRepairCensus(fixture.objectId));
}

/**
 * A copy with the same signed preimage (so the same digest) and an invalid signature.
 * @param message - The genuine row.
 * @param sender - The forger's transport identity.
 * @returns The forged copy.
 */
export function forged(message: Message, sender: string): Message {
	const envelope = V3Envelope.decode(message.data);
	const data = V3Envelope.encode({
		canonicalPreimage: envelope.canonicalPreimage,
		signature: new Uint8Array(64).fill(7),
	}).finish();
	return envelopeMessage(message.objectId, data, sender);
}

/**
 * Gossip junk too large for the creator's gossip queue: refused at once, naming its sender.
 * @param sender - The publishing identity.
 * @param topic - The room's live topic.
 */
export async function oversizedGossip(sender: DRPNetworkNode, topic: string): Promise<void> {
	const data = new Uint8Array(ROOM_PARAMETERS.maxPendingBytes / 2 + 1).fill(1);
	await sender.publishMessage(topic, envelopeMessage(topic, data, sender.peerId));
}
