/**
 * Main-thread fallback / `?mainThread` opt-out entrypoint for the Three.js Arena.
 * Runs the exact same real DRPNode + modular network + createArenaRoom directly on the main thread.
 */
import { acquireBrowserIdentity } from "@ts-drp/example-browser-network";
import { createModularBrowserNetwork } from "@ts-drp/example-browser-network/session";
import { v3RoomNoDirectConnectionNotice } from "@ts-drp/example-v3-room";
import { createV3RoomShutdown } from "@ts-drp/example-v3-room/shutdown";
import { DRPNode } from "@ts-drp/node";

import { type ArenaTransportBridge, mountArenaPage } from "./arena-page";
import { type ArenaSnapshot, createArenaRoom } from "./arena-room";
import type { ArenaWorkerNetwork, ArenaWorkerSessionSnapshot } from "./arena-worker-contract";
import { env } from "./env";
import { getArenaNetworkConfigFromEnv, isModularNetworkEnv } from "./network-config";

/** Starts the Three.js Arena directly on the main thread. */
export async function mainOnMainThread(): Promise<void> {
	const identity = await acquireBrowserIdentity({
		lockPrefix: "ts-drp:threejs-arena:v3:identity-slot",
		seedKey: "ts-drp:threejs-arena:v3:identity-seed",
	});
	const selected = getArenaNetworkConfigFromEnv(env);
	const config = {
		...selected,
		keychain_config: { ...selected.keychain_config, private_key_seed: identity.seed },
	};
	const modular = isModularNetworkEnv(env) ? createModularBrowserNetwork(config, env) : undefined;
	const node = modular?.node ?? new DRPNode(config);
	await node.start();

	const projectionListeners = new Set<(snap: ArenaSnapshot) => void>();
	const networkListeners = new Set<(net: ArenaWorkerNetwork) => void>();

	const arena = createArenaRoom(node, (snap) => {
		for (const listener of projectionListeners) listener(snap);
	});

	let dialable = false;
	const emitNetwork = (): void => {
		const info: ArenaWorkerNetwork = {
			peerId: node.networkNode.peerId,
			peers: node.networkNode.getAllPeers(),
			dialable,
			directNotice: v3RoomNoDirectConnectionNotice(node.networkNode),
		};
		for (const listener of networkListeners) listener(info);
	};
	const timer = setInterval(emitNetwork, env.renderInfoInterval);
	void node.networkNode.isDialable(() => {
		dialable = true;
		emitNetwork();
	});

	const bridge: ArenaTransportBridge = {
		mode: "main-thread",
		create: (enrollments) => arena.create(enrollments),
		join: (invite) => arena.join(invite),
		placeCell: (input) => arena.placeCell(input),
		triggerRollover: () => arena.triggerRollover(),
		hostMigrationBackup: (targetPeerId) => arena.hostMigrationBackup(targetPeerId),
		hostMigrationQuorum2of3: (targetPeerIds) => arena.hostMigrationQuorum2of3(targetPeerIds),
		hostMigrationBft3of4: (targetPeerIds) => arena.hostMigrationBft3of4(targetPeerIds),
		hostMigrationHandoff: (targetPeerId) => arena.hostMigrationHandoff(targetPeerId),
		hostMigrationSeal: () => arena.hostMigrationSeal(),
		snapshot: () => arena.snapshot(),
		refresh: () => Promise.resolve(arena.snapshot()),
		session: (): Promise<ArenaWorkerSessionSnapshot> =>
			Promise.resolve(
				(modular?.snapshot() as ArenaWorkerSessionSnapshot | undefined) ?? { peerId: node.networkNode.peerId }
			),
		close: createV3RoomShutdown(
			() => {
				clearInterval(timer);
				return arena.close();
			},
			async () => {
				await (modular ?? node).stop();
				identity.release();
			}
		),
		sendEphemeral: (input) => {
			if (input.recipients !== undefined) {
				void arena.ephemeralManager.publishEphemeralTo(input.recipients, {
					class: input.class,
					key: input.key,
					payload: input.payload,
				});
			} else {
				void arena.ephemeralManager.publishEphemeral({
					class: input.class,
					key: input.key,
					payload: input.payload,
				});
			}
		},
		subscribeEphemeral: (listener) =>
			arena.ephemeralManager.subscribeEphemeral((frame) => {
				listener({
					class: frame.class,
					key: frame.key,
					payload: frame.payload,
					sequence: frame.sequence,
					sender: frame.sender,
				});
			}),
		onProjection: (listener) => {
			projectionListeners.add(listener);
			return () => projectionListeners.delete(listener);
		},
		onNetwork: (listener) => {
			networkListeners.add(listener);
			emitNetwork();
			return () => networkListeners.delete(listener);
		},
	};

	const unmount = mountArenaPage(bridge);
	emitNetwork();
	window.addEventListener(
		"beforeunload",
		() => {
			unmount();
			void bridge.close().catch(() => console.error("Could not confirm the final save before leaving."));
		},
		{ once: true }
	);
}
