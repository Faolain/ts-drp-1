import { type BrowserNetworkEnv, readBrowserNetworkEnv } from "@ts-drp/example-browser-network";

const metaEnv = import.meta.env;

function parseRoomWorkerFlag(raw: string | undefined): boolean {
	if (raw === undefined) return true;
	const normalized = raw.trim().toLowerCase();
	if (normalized === "" || normalized === "true" || normalized === "1") return true;
	if (normalized === "false" || normalized === "0") return false;
	return true;
}

export interface RichTextEnv extends BrowserNetworkEnv {
	readonly renderInfoInterval: number;
	readonly roomWorker: boolean;
}

export const env: RichTextEnv = {
	...readBrowserNetworkEnv(metaEnv),
	renderInfoInterval: Number(metaEnv.VITE_RENDER_INFO_INTERVAL) || 250,
	roomWorker: parseRoomWorkerFlag(metaEnv.VITE_ROOM_WORKER),
};
