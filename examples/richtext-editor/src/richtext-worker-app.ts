/**
 * Worker-side Rich-Text Editor app: hosts the real DRPNode, modular WebRTC/relay network,
 * real v3-room (with OPFS SQLite-WASM + authorSequenceBlocks: 1), and the room-worker ephemeral v4 proxy.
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

import { env } from "./env";
import { getRichTextNetworkConfigFromEnv, isModularNetworkEnv } from "./network-config";
import { createRichTextRoom } from "./richtext-room";
import {
	RICHTEXT_WORKER_CONTRACT,
	type RichTextWorkerCommands,
	type RichTextWorkerInit,
	type RichTextWorkerNetwork,
	type RichTextWorkerReady,
	type RichTextWorkerSessionSnapshot,
} from "./richtext-worker-contract";

export default defineRoomWorkerApp<RichTextWorkerInit>({
	contract: RICHTEXT_WORKER_CONTRACT,
	errors: V3_ROOM_WORKER_ERROR_CODECS,
	async open(context) {
		const selected = getRichTextNetworkConfigFromEnv(env);
		const config = v3RoomWorkerNodeConfig(selected, { seed: context.init.seed }, context.storage);
		const modular = isModularNetworkEnv(env) ? createModularBrowserNetwork(config, env) : undefined;
		const node = modular?.node ?? new DRPNode(config);
		await node.start();

		const editorRoom = createRichTextRoom(node, (snap) => context.emit("projection", snap));

		let dialable = false;
		let lastNetworkJson = "";
		const session = (): RichTextWorkerSessionSnapshot =>
			(modular?.snapshot() as RichTextWorkerSessionSnapshot | undefined) ?? { peerId: node.networkNode.peerId };
		const pushNetwork = (): void => {
			const info: RichTextWorkerNetwork = {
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

		const ready: RichTextWorkerReady = {
			peerId: node.networkNode.peerId,
			snapshot: editorRoom.snapshot(),
			session: session(),
		};

		const commands: RichTextWorkerCommands = {
			create: (enrollments) => editorRoom.create(enrollments),
			join: (invite) => editorRoom.join(invite),
			applyEdit: (edit) => editorRoom.applyEdit(edit),
			flush: () => editorRoom.flush(),
			triggerRollover: () => editorRoom.triggerRollover(),
			readArchivedEpoch: (epoch) => editorRoom.readArchivedEpoch(epoch),
			eraseArchivedEpoch: (epoch) => editorRoom.eraseArchivedEpoch(epoch),
			hostMigrationBackup: (targetPeerId) => editorRoom.hostMigrationBackup(targetPeerId),
			hostMigrationQuorum2of3: (targetPeerIds) => editorRoom.hostMigrationQuorum2of3(targetPeerIds),
			hostMigrationBft3of4: (targetPeerIds) => editorRoom.hostMigrationBft3of4(targetPeerIds),
			hostMigrationHandoff: (targetPeerId) => editorRoom.hostMigrationHandoff(targetPeerId),
			hostMigrationSeal: () => editorRoom.hostMigrationSeal(),
			snapshot: () => editorRoom.snapshot(),
			close: () => editorRoom.close(),
			stop,
			session: () => session(),
		};

		return {
			info: ready,
			commands,
			ephemeral: bindV3RoomWorkerEphemeral(context, editorRoom.ephemeralManager),
			async close(): Promise<void> {
				await editorRoom.close().catch((error: unknown) => console.error("Failed to close richtext room", error));
				await stop().catch((error: unknown) => console.error("Failed to stop richtext node", error));
			},
		};
	},
});
