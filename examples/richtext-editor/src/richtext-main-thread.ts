/**
 * Main-thread fallback entry for the Live Collaborative Rich-Text Editor (`idb-strict`).
 */
import { acquireBrowserIdentity } from "@ts-drp/example-browser-network";
import { createModularBrowserNetwork } from "@ts-drp/example-browser-network/session";
import { v3RoomNoDirectConnectionNotice } from "@ts-drp/example-v3-room";
import { DRPNode } from "@ts-drp/node";

import { env } from "./env";
import { getRichTextNetworkConfigFromEnv, isModularNetworkEnv } from "./network-config";
import { mountRichTextPage, type RichTextTransportBridge } from "./richtext-page";
import { createRichTextRoom, type RichTextRoomSnapshot } from "./richtext-room";
import type { RichTextWorkerNetwork, RichTextWorkerSessionSnapshot } from "./richtext-worker-contract";

export async function mainOnMainThread(): Promise<void> {
	const identity = await acquireBrowserIdentity({
		lockPrefix: "ts-drp:richtext-editor:v1:identity-slot",
		seedKey: "ts-drp:richtext-editor:v1:identity-seed",
	});
	const config = {
		...getRichTextNetworkConfigFromEnv(env),
		keychain_config: { private_key_seed: identity.seed },
	};
	const modular = isModularNetworkEnv(env) ? createModularBrowserNetwork(config, env) : undefined;
	const node = modular?.node ?? new DRPNode(config);
	await node.start();

	const projectionListeners = new Set<(snap: RichTextRoomSnapshot) => void>();
	const networkListeners = new Set<(net: RichTextWorkerNetwork) => void>();

	let latestSnap: RichTextRoomSnapshot | undefined;
	const editorRoom = createRichTextRoom(node, (snap) => {
		latestSnap = snap;
		for (const listener of projectionListeners) listener(snap);
	});
	latestSnap = editorRoom.snapshot();

	let dialable = false;
	const networkInfo = (): RichTextWorkerNetwork => ({
		peerId: node.networkNode.peerId,
		peers: node.networkNode.getAllPeers(),
		dialable,
		directNotice: v3RoomNoDirectConnectionNotice(node.networkNode),
	});
	const pushNetwork = (): void => {
		const info = networkInfo();
		for (const listener of networkListeners) listener(info);
	};
	const networkTimer = setInterval(pushNetwork, env.renderInfoInterval);
	pushNetwork();
	void node.networkNode.isDialable(() => {
		dialable = true;
		pushNetwork();
	});

	const bridge: RichTextTransportBridge = {
		mode: "main-thread",
		create: async (enrollments) => {
			latestSnap = await editorRoom.create(enrollments);
			return latestSnap;
		},
		join: async (invite) => {
			latestSnap = await editorRoom.join(invite);
			return latestSnap;
		},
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
		snapshot: () => latestSnap ?? editorRoom.snapshot(),
		refresh: () => {
			latestSnap = editorRoom.snapshot();
			return Promise.resolve(latestSnap);
		},
		session: () =>
			Promise.resolve(
				(modular?.snapshot() as RichTextWorkerSessionSnapshot | undefined) ?? { peerId: node.networkNode.peerId }
			),
		close: async () => {
			clearInterval(networkTimer);
			await editorRoom.close();
			await (modular ?? node).stop();
			identity.release();
		},
		sendEphemeral: (input) => {
			void editorRoom.ephemeralManager.publishEphemeral({
				class: input.class,
				key: input.key,
				payload: input.payload,
			});
		},
		subscribeEphemeral: (listener) =>
			editorRoom.ephemeralManager.subscribeEphemeral((frame) => {
				listener({
					sender: frame.sender,
					class: frame.class,
					key: frame.key,
					payload: frame.payload,
					sequence: frame.sequence,
				});
			}),
		onProjection: (listener) => {
			projectionListeners.add(listener);
			return () => projectionListeners.delete(listener);
		},
		onNetwork: (listener) => {
			networkListeners.add(listener);
			listener(networkInfo());
			return () => networkListeners.delete(listener);
		},
	};

	const unmount = mountRichTextPage(bridge);
	const flushBestEffort = (): void => {
		void bridge.flush().catch(() => undefined);
	};
	const onVisibilityChange = (): void => {
		if (document.visibilityState === "hidden") flushBestEffort();
	};
	document.addEventListener("visibilitychange", onVisibilityChange);
	window.addEventListener("pagehide", flushBestEffort);
	window.addEventListener(
		"beforeunload",
		() => {
			document.removeEventListener("visibilitychange", onVisibilityChange);
			window.removeEventListener("pagehide", flushBestEffort);
			unmount();
			void bridge.close().catch(() => undefined);
		},
		{ once: true }
	);
}
