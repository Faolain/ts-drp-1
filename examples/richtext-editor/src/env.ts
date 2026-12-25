import type { BrowserNetworkEnv } from "@ts-drp/example-browser-network/config";

export interface RichTextEnvConfig extends BrowserNetworkEnv {
	readonly bootstrapPeers: string;
	readonly discoveryInterval: number;
	readonly renderInfoInterval: number;
	readonly mode: string;
	readonly roomWorker: boolean;
}

function getNumberFromEnv(value: unknown, fallback: number): number {
	const parsed = Number(value);
	return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

function getListFromEnv(value: string | undefined): readonly string[] | undefined {
	const values = value
		?.split(",")
		.map((entry) => entry.trim())
		.filter((entry) => entry.length > 0);
	return values === undefined || values.length === 0 ? undefined : values;
}

function parseRoomWorkerFlag(raw: string | undefined): boolean {
	if (raw === undefined) return true;
	const normalized = raw.trim().toLowerCase();
	if (normalized === "" || normalized === "true" || normalized === "1") return true;
	if (normalized === "false" || normalized === "0") return false;
	return true;
}

export const env: RichTextEnvConfig = {
	allowInsecureFixture: import.meta.env.VITE_ALLOW_INSECURE_FIXTURE,
	bootstrapPeers: import.meta.env.VITE_BOOTSTRAP_PEERS ?? "",
	discoveryInterval: getNumberFromEnv(import.meta.env.VITE_DISCOVERY_INTERVAL, 0),
	enablePrometheusMetrics: false,
	iceServers: import.meta.env.VITE_ICE_SERVERS,
	iceTransportPolicy: import.meta.env.VITE_ICE_TRANSPORT_POLICY,
	membershipInvite: import.meta.env.VITE_MEMBERSHIP_INVITE,
	mode: import.meta.env.MODE,
	networkMode: import.meta.env.VITE_NETWORK_MODE,
	nostrRelays: getListFromEnv(import.meta.env.VITE_NOSTR_RELAYS),
	nostrSecretKey: import.meta.env.VITE_NOSTR_SECRET_KEY,
	relayOperatorGroups: import.meta.env.VITE_RELAY_OPERATOR_GROUPS,
	renderInfoInterval: getNumberFromEnv(import.meta.env.VITE_RENDER_INFO_INTERVAL, 250),
	rendezvousEndpoints: import.meta.env.VITE_RENDEZVOUS_ENDPOINTS,
	rendezvousInvite: import.meta.env.VITE_RENDEZVOUS_INVITE,
	rendezvousNamespace: import.meta.env.VITE_RENDEZVOUS_NAMESPACE,
	roomWorker: parseRoomWorkerFlag(import.meta.env.VITE_ROOM_WORKER),
	routingEndpoints: import.meta.env.VITE_ROUTING_ENDPOINTS,
};
