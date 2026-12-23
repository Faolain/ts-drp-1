/**
 * Page entry for worker-hosted Live Collaborative Rich-Text Editor (the default).
 */
import { acquireBrowserIdentity } from "@ts-drp/example-browser-network";
import {
	forwardV3RoomWorkerObservation,
	requestBrowserVoterPersistence,
	V3_ROOM_WORKER_ERROR_CODECS,
	v3RoomWorkerPeerCacheKeys,
} from "@ts-drp/example-v3-room";
import { RoomWorkerUnsupported } from "@ts-drp/room-worker";
import { openRoomWorker } from "@ts-drp/room-worker/page";

import { env } from "./env";
import { getRichTextNetworkConfigFromEnv } from "./network-config";
import { mountRichTextPage, type RichTextTransportBridge } from "./richtext-page";
import type { RichTextRoomSnapshot } from "./richtext-room";
import {
	RICHTEXT_WORKER_CONTRACT,
	type RichTextWorkerCommands,
	type RichTextWorkerInit,
	type RichTextWorkerNetwork,
	type RichTextWorkerReady,
} from "./richtext-worker-contract";

/**
 * @param fallback - Opens the editor on the main thread.
 * @returns Completion of worker startup or fallback.
 */
export async function mainWithRoomWorker(fallback: () => Promise<void>): Promise<void> {
	const identity = await acquireBrowserIdentity({
		lockPrefix: "ts-drp:richtext-editor:v1:identity-slot",
		seedKey: "ts-drp:richtext-editor:v1:identity-seed",
	});
	const config = getRichTextNetworkConfigFromEnv(env);
	const init: RichTextWorkerInit = { seed: identity.seed };
	// Workers can observe persistence but only the page can request it.
	void requestBrowserVoterPersistence();
	const onDiagnostic = forwardV3RoomWorkerObservation();

	let handle: ReturnType<typeof openRoomWorker<RichTextWorkerCommands>>;
	let ready: RichTextWorkerReady;
	try {
		handle = openRoomWorker<RichTextWorkerCommands>({
			spawn: () =>
				new Worker(new URL("./richtext-worker.ts", import.meta.url), { type: "module", name: "richtext-editor" }),
			contract: RICHTEXT_WORKER_CONTRACT,
			init,
			errors: V3_ROOM_WORKER_ERROR_CODECS,
			localStorageKeys: v3RoomWorkerPeerCacheKeys(config),
			...(onDiagnostic === undefined ? {} : { onDiagnostic }),
		});
		ready = (await handle.ready) as RichTextWorkerReady;
	} catch (error) {
		identity.release();
		if (error instanceof RoomWorkerUnsupported) {
			console.warn("Rich-text room worker unsupported; falling back to main thread", error.missing);
			return fallback();
		}
		throw error;
	}

	let latestSnap = ready.snapshot;
	const projectionListeners = new Set<(snap: RichTextRoomSnapshot) => void>();
	const networkListeners = new Set<(net: RichTextWorkerNetwork) => void>();

	handle.on("projection", (value) => {
		latestSnap = value as RichTextRoomSnapshot;
		for (const listener of projectionListeners) listener(latestSnap);
	});
	handle.on("network", (value) => {
		const net = value as RichTextWorkerNetwork;
		for (const listener of networkListeners) listener(net);
	});
	handle.onCrash((error) => {
		console.error("Rich-text room worker crashed", error);
	});

	const bridge: RichTextTransportBridge = {
		mode: "worker",
		create: async (enrollments) => {
			latestSnap = await handle.call("create", enrollments);
			return latestSnap;
		},
		join: async (invite) => {
			latestSnap = await handle.call("join", invite);
			return latestSnap;
		},
		applyEdit: (edit) => handle.call("applyEdit", edit),
		flush: () => handle.call("flush"),
		triggerRollover: () => handle.call("triggerRollover"),
		readArchivedEpoch: (epoch) => handle.call("readArchivedEpoch", epoch),
		eraseArchivedEpoch: (epoch) => handle.call("eraseArchivedEpoch", epoch),
		hostMigrationBackup: (targetPeerId) => handle.call("hostMigrationBackup", targetPeerId),
		hostMigrationQuorum2of3: (targetPeerIds) => handle.call("hostMigrationQuorum2of3", targetPeerIds),
		hostMigrationBft3of4: (targetPeerIds) => handle.call("hostMigrationBft3of4", targetPeerIds),
		hostMigrationHandoff: (targetPeerId) => handle.call("hostMigrationHandoff", targetPeerId),
		hostMigrationSeal: () => handle.call("hostMigrationSeal"),
		snapshot: () => latestSnap,
		refresh: async () => {
			latestSnap = await handle.call("snapshot");
			return latestSnap;
		},
		session: () => handle.call("session"),
		close: () => handle.close(),
		sendEphemeral: (input) => handle.sendEphemeral(input),
		subscribeEphemeral: (listener) => handle.subscribeEphemeral(listener),
		onProjection: (listener) => {
			projectionListeners.add(listener);
			return () => projectionListeners.delete(listener);
		},
		onNetwork: (listener) => {
			networkListeners.add(listener);
			const current = handle.latest("network") as RichTextWorkerNetwork | undefined;
			if (current !== undefined) listener(current);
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
			void handle.close().catch(() => undefined);
		},
		{ once: true }
	);
}
