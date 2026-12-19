import { decodeCanonical } from "@ts-drp/canonical";
import type { DRPNode } from "@ts-drp/node";
import type { V3RoomSession } from "@ts-drp/node/v3-room";
import type { RoomWorkerEphemeralFrame, RoomWorkerEphemeralPublishInput } from "@ts-drp/room-worker";

import { createV3RoomEphemeralManager } from "./ephemeral.js";

export interface PresencePort {
	sendEphemeral(input: RoomWorkerEphemeralPublishInput): void;
	subscribeEphemeral(listener: (frame: RoomWorkerEphemeralFrame) => void): () => void;
}

// Presence has its own topic and permissions. Connected observers may point, but
// never gain access to the room's writer-only ephemeral or durable operations.
type PresenceRoom = Pick<V3RoomSession, "invite" | "objectId" | "connectedPeers" | "authority" | "onAdopted">;
export function createRoomPresence(node: DRPNode): PresencePort & {
	manager: ReturnType<typeof createV3RoomEphemeralManager>;
	bind(room: PresenceRoom): void;
	close(): Promise<void>;
} {
	const manager = createV3RoomEphemeralManager({
		options: {
			wireVersion: 4,
			maxMessageBytes: 128,
			maxSequencedKeys: 1,
			maxSequencedSenders: 64,
			receiveRateLimit: { messagesPerSecond: 32, burstMessages: 12, bytesPerSecond: 4096, burstBytes: 1536 },
		},
	});
	let network: ReturnType<DRPNode["openRoomNetwork"]> | undefined;
	const port: PresencePort = {
		sendEphemeral(input) {
			void manager.publishEphemeral(input).catch(() => false);
		},
		subscribeEphemeral(listener) {
			return manager.subscribeEphemeral(listener);
		},
	};
	return {
		manager,
		...port,
		bind(room: PresenceRoom): void {
			if (manager.closed()) return;
			const objectId = "presence:" + room.objectId;
			// Session.authority() describes successors only. At epoch zero use the
			// genesis pin and ACL from the session's already authenticated invite.
			const bytes = Uint8Array.from(room.invite.match(/../gu) ?? [], (octet) => Number.parseInt(octet, 16));
			const invite = decodeCanonical(bytes) as {
				pinnedGenesisAnchorDigest: string;
				exactCanonicalGenesisAnchorPreimageBytes: Uint8Array;
			};
			const anchor = decodeCanonical(invite.exactCanonicalGenesisAnchorPreimageBytes) as { aclDigest: string };
			const genesis = {
				objectId,
				epoch: 0,
				anchorDigest: invite.pinnedGenesisAnchorDigest,
				aclDigest: anchor.aclDigest,
			};
			const transport = (network ??= node.openRoomNetwork(objectId));
			manager.openEphemeralChannel({
				...(room.onAdopted ? { onAdopted: room.onAdopted.bind(room) } : {}),
				authority: () => room.authority(),
				openEphemeral: (options) =>
					transport.openEphemeral(
						{
							currentAuthority() {
								const current = room.authority();
								return current ? { ...current, objectId } : genesis;
							},
							authorForPeer: (peer) => peer,
							isCurrentWriter: (peer) => room.connectedPeers().includes(peer),
						},
						options
					),
			});
		},
		async close(): Promise<void> {
			manager.close();
			await network?.close();
		},
	};
}

// One leading and one coalesced trailing update. Expiry is measured from
// reception, so lost clears and disconnected peers require no clock sync.
export function trackPresence(
	port: PresencePort,
	key: string,
	size: number,
	interval: number,
	render: (peers: ReadonlyMap<string, Uint8Array>) => void
): { publish(payload?: Uint8Array): void; dispose(): void } {
	const peers = new Map<string, Uint8Array>();
	const timers = new Map<string, ReturnType<typeof setTimeout>>();
	let closed = false;
	function remove(sender: string): void {
		clearTimeout(timers.get(sender));
		timers.delete(sender);
		if (peers.delete(sender)) render(peers);
	}
	const unsubscribe = port.subscribeEphemeral((frame) => {
		if (closed || frame.key !== key || frame.class !== "unreliable-sequenced") return;
		const { sender, payload } = frame;
		if (payload.length === 1 && payload[0] === 0) {
			remove(sender);
			return;
		}
		if (payload.length !== size || (size === 1 && payload[0] !== 1) || (!peers.has(sender) && peers.size >= 64)) return;
		clearTimeout(timers.get(sender));
		timers.set(
			sender,
			setTimeout(() => remove(sender), 3000)
		);
		peers.set(sender, payload);
		render(peers);
	});
	let timer: ReturnType<typeof setTimeout> | undefined;
	let latest: Uint8Array | undefined;
	let next = 0;
	function flush(): void {
		timer = undefined;
		if (!latest || closed) return;
		next = performance.now() + interval;
		port.sendEphemeral({ class: "unreliable-sequenced", key, payload: latest });
		latest = undefined;
	}
	return {
		publish(payload?: Uint8Array): void {
			if (closed) return;
			latest = payload ?? Uint8Array.of(0);
			const delay = next - performance.now();
			if (!payload || delay <= 0) {
				clearTimeout(timer);
				flush();
			} else timer ??= setTimeout(flush, delay);
		},
		dispose(): void {
			closed = true;
			unsubscribe();
			clearTimeout(timer);
			for (const t of timers.values()) clearTimeout(t);
			timers.clear();
			peers.clear();
			render(peers);
		},
	};
}
