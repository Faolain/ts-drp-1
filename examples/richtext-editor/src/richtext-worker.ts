/**
 * Dedicated worker entry for the Rich-Text Editor (runs `opfs-sqlite-strict` + `DRPNode`).
 */
import { serveRoomWorker } from "@ts-drp/room-worker/worker";

import app from "./richtext-worker-app";

declare const self: {
	postMessage(message: unknown, transfer?: Transferable[]): void;
	addEventListener(type: "message", listener: (event: MessageEvent) => void): void;
	removeEventListener(type: "message", listener: (event: MessageEvent) => void): void;
};

serveRoomWorker(app, self);
