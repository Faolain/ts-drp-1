/**
 * Dedicated worker entry for the Three.js Arena room.
 * Installs Node polyfills and room-worker RTC globals before loading the network/node app.
 */
import { installV3RoomWorkerObservation } from "@ts-drp/example-v3-room/worker-observation";
import { serveRoomWorker } from "@ts-drp/room-worker/worker";
// @ts-expect-error -- untyped shim from vite-plugin-node-polyfills
import { Buffer } from "vite-plugin-node-polyfills/shims/buffer";
// @ts-expect-error -- untyped shim from vite-plugin-node-polyfills
import process from "vite-plugin-node-polyfills/shims/process";

import { ARENA_WORKER_CONTRACT } from "./arena-worker-contract";

for (const [name, value] of [
	["Buffer", Buffer],
	["process", process],
	["global", globalThis],
] as const) {
	if (Reflect.get(globalThis, name) === undefined) Reflect.set(globalThis, name, value);
}

serveRoomWorker({
	contract: ARENA_WORKER_CONTRACT,
	load: () => import("./arena-worker-app"),
	beforeOpen: ({ diagnosticsEnabled, diagnostic }) => {
		if (diagnosticsEnabled) installV3RoomWorkerObservation(diagnostic);
	},
});
