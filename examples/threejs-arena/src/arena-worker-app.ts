/**
 * Worker-side Three.js Arena app: hosts the real DRPNode, modular WebRTC/relay network,
 * real v3-room (with authorSequenceBlocks: 1), and the room-worker ephemeral proxy.
 */
import { createModularBrowserNetwork } from "@ts-drp/example-browser-network/session";
import {
	bindV3RoomWorkerEphemeral,
	V3_ROOM_WORKER_ERROR_CODECS,
	v3RoomNoDirectConnectionNotice,
	v3RoomWorkerNodeConfig,
} from "@ts-drp/example-v3-room";
import { DRPNode } from "@ts-drp/node";
import { defineRoomWorkerApp } from "@ts-drp/room-worker/worker";

import { createArenaRoom } from "./arena-room";
import {
	ARENA_WORKER_CONTRACT,
	type ArenaWorkerCommands,
	type ArenaWorkerInit,
	type ArenaWorkerNetwork,
	type ArenaWorkerReady,
	type ArenaWorkerSessionSnapshot,
} from "./arena-worker-contract";
import { env } from "./env";
import { getArenaNetworkConfigFromEnv, isModularNetworkEnv } from "./network-config";

export default defineRoomWorkerApp<ArenaWorkerInit>({
	contract: ARENA_WORKER_CONTRACT,
	errors: V3_ROOM_WORKER_ERROR_CODECS,
	async open(context) {
		const selected = getArenaNetworkConfigFromEnv(env);
		const config = v3RoomWorkerNodeConfig(selected, { seed: context.init.seed }, context.storage);
		const modular = isModularNetworkEnv(env) ? createModularBrowserNetwork(config, env) : undefined;
		const node = modular?.node ?? new DRPNode(config);
		await node.start();

		const arena = createArenaRoom(node, (snap) => context.emit("projection", snap));

		let dialable = false;
		let lastNetworkJson = "";
		const session = (): ArenaWorkerSessionSnapshot =>
			(modular?.snapshot() as ArenaWorkerSessionSnapshot | undefined) ?? { peerId: node.networkNode.peerId };
		const pushNetwork = (): void => {
			const info: ArenaWorkerNetwork = {
				peerId: node.networkNode.peerId,
				peers: node.networkNode.getAllPeers(),
				dialable,
				directNotice: v3RoomNoDirectConnectionNotice(node.networkNode),
			};
			const json = JSON.stringify(info);
			if (json === lastNetworkJson) return;
			lastNetworkJson = json;
			context.emit("network", info);
		};
		const networkTimer = setInterval(pushNetwork, env.renderInfoInterval);
		pushNetwork();
		void node.networkNode.isDialable(() => {
			dialable = true;
			pushNetwork();
		});

		let stopped: Promise<void> | undefined;
		const stop = (): Promise<void> => {
			stopped ??= (async (): Promise<void> => {
				clearInterval(networkTimer);
				await (modular ?? node).stop();
			})();
			return stopped;
		};

		const ready: ArenaWorkerReady = {
			peerId: node.networkNode.peerId,
			snapshot: arena.snapshot(),
			session: session(),
		};

		const commands: ArenaWorkerCommands = {
			create: (enrollments) => arena.create(enrollments),
			join: (invite) => arena.join(invite),
			placeCell: (cell) => arena.placeCell(cell),
			triggerRollover: () => arena.triggerRollover(),
			hostMigrationBackup: (targetPeerId) => arena.hostMigrationBackup(targetPeerId),
			hostMigrationQuorum2of3: (targetPeerIds) => arena.hostMigrationQuorum2of3(targetPeerIds),
			hostMigrationBft3of4: (targetPeerIds) => arena.hostMigrationBft3of4(targetPeerIds),
			hostMigrationHandoff: (targetPeerId) => arena.hostMigrationHandoff(targetPeerId),
			hostMigrationSeal: () => arena.hostMigrationSeal(),
			snapshot: () => arena.snapshot(),
			close: () => arena.close(),
			stop,
			session: () => session(),
		};

		return {
			info: ready,
			commands,
			ephemeral: bindV3RoomWorkerEphemeral(context, arena.ephemeralManager),
			async close(): Promise<void> {
				await arena.close().catch((error: unknown) => console.error("Failed to close arena room", error));
				await stop().catch((error: unknown) => console.error("Failed to stop arena node", error));
			},
		};
	},
});
