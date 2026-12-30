/**
 * Page entry for worker-hosted Three.js Arena (the default).
 * Opens the real ts-drp v3 room inside a dedicated room worker and bridges 60 Hz ephemeral
 * frames over `@ts-drp/room-worker`'s zero-copy ephemeral proxy.
 */
import { acquireBrowserIdentity } from "@ts-drp/example-browser-network";
import {
	forwardV3RoomWorkerObservation,
	requestBrowserVoterPersistence,
	V3_ROOM_WORKER_ERROR_CODECS,
	v3RoomWorkerPeerCacheKeys,
} from "@ts-drp/example-v3-room";
import { createV3RoomWorkerShutdown } from "@ts-drp/example-v3-room/shutdown";
import { RoomWorkerUnsupported } from "@ts-drp/room-worker";
import { openRoomWorker } from "@ts-drp/room-worker/page";

import { type ArenaTransportBridge, mountArenaPage } from "./arena-page";
import type { ArenaSnapshot } from "./arena-room";
import {
	ARENA_WORKER_CONTRACT,
	type ArenaWorkerCommands,
	type ArenaWorkerInit,
	type ArenaWorkerNetwork,
	type ArenaWorkerReady,
} from "./arena-worker-contract";
import { env } from "./env";
import { getArenaNetworkConfigFromEnv } from "./network-config";

/**
 * Starts the Arena in a dedicated room worker, falling back to `fallback` if unsupported.
 * @param fallback - Main-thread fallback entrypoint.
 * @param mount - Page consuming the Arena transport.
 * @returns A promise that resolves after startup.
 */
export async function mainWithRoomWorker(
	fallback: () => Promise<void>,
	mount: typeof mountArenaPage = mountArenaPage
): Promise<void> {
	const identity = await acquireBrowserIdentity({
		lockPrefix: "ts-drp:threejs-arena:v3:identity-slot",
		seedKey: "ts-drp:threejs-arena:v3:identity-seed",
	});
	const config = getArenaNetworkConfigFromEnv(env);
	const init: ArenaWorkerInit = { seed: identity.seed };
	// Workers can observe persistence but only the page can request it.
	void requestBrowserVoterPersistence();
	const onDiagnostic = forwardV3RoomWorkerObservation();

	let handle: ReturnType<typeof openRoomWorker<ArenaWorkerCommands>>;
	let ready: ArenaWorkerReady;
	try {
		handle = openRoomWorker<ArenaWorkerCommands>({
			spawn: () => new Worker(new URL("./arena-worker.ts", import.meta.url), { type: "module", name: "threejs-arena" }),
			contract: ARENA_WORKER_CONTRACT,
			init,
			errors: V3_ROOM_WORKER_ERROR_CODECS,
			localStorageKeys: v3RoomWorkerPeerCacheKeys(config),
			...(onDiagnostic === undefined ? {} : { onDiagnostic }),
		});
		ready = (await handle.ready) as ArenaWorkerReady;
	} catch (error) {
		identity.release();
		if (error instanceof RoomWorkerUnsupported) {
			console.warn("Arena room worker unsupported; falling back to main thread", error.missing);
			return fallback();
		}
		throw error;
	}

	let latestSnap = ready.snapshot;
	const projectionListeners = new Set<(snap: ArenaSnapshot) => void>();
	const networkListeners = new Set<(net: ArenaWorkerNetwork) => void>();

	handle.on("projection", (value) => {
		latestSnap = value as ArenaSnapshot;
		for (const listener of projectionListeners) listener(latestSnap);
	});
	handle.on("network", (value) => {
		const net = value as ArenaWorkerNetwork;
		for (const listener of networkListeners) listener(net);
	});
	const bridge: ArenaTransportBridge = {
		mode: "worker",
		create: async (enrollments) => {
			latestSnap = await handle.call("create", enrollments);
			return latestSnap;
		},
		join: async (invite) => {
			latestSnap = await handle.call("join", invite);
			return latestSnap;
		},
		placeCell: (input) => handle.call("placeCell", input),
		triggerRollover: () => handle.call("triggerRollover"),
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
		close: createV3RoomWorkerShutdown(handle, identity),
		sendEphemeral: (input) => handle.sendEphemeral(input),
		subscribeEphemeral: (listener) => handle.subscribeEphemeral(listener),
		onProjection: (listener) => {
			projectionListeners.add(listener);
			return () => projectionListeners.delete(listener);
		},
		onNetwork: (listener) => {
			networkListeners.add(listener);
			const current = handle.latest("network") as ArenaWorkerNetwork | undefined;
			if (current !== undefined) listener(current);
			return () => networkListeners.delete(listener);
		},
	};

	const unmount = mount(bridge);
	handle.onCrash((error) => {
		unmount();
		console.error("Arena room worker crashed", error);
	});

	window.addEventListener(
		"beforeunload",
		() => {
			unmount();
			void bridge.close().catch(() => console.error("Could not confirm the final save before leaving."));
		},
		{ once: true }
	);
}
