/// <reference types="vite/client" />

interface ImportMetaEnv {
	readonly VITE_BOOTSTRAP_PEERS?: string;
	readonly VITE_DISCOVERY_INTERVAL?: string;
	readonly VITE_ALLOW_INSECURE_FIXTURE?: string;
	readonly VITE_NETWORK_MODE?: string;
	readonly VITE_RENDEZVOUS_ENDPOINTS?: string;
	readonly VITE_RENDEZVOUS_INVITE?: string;
	readonly VITE_NOSTR_RELAYS?: string;
	readonly VITE_NOSTR_SECRET_KEY?: string;
	readonly VITE_RENDEZVOUS_NAMESPACE?: string;
	readonly VITE_ROUTING_ENDPOINTS?: string;
	readonly VITE_RELAY_OPERATOR_GROUPS?: string;
	readonly VITE_ICE_SERVERS?: string;
	readonly VITE_ICE_TRANSPORT_POLICY?: string;
	readonly VITE_MEMBERSHIP_INVITE?: string;
	readonly VITE_RENDER_INFO_INTERVAL?: string;
	readonly VITE_ROOM_WORKER?: string;
}

interface ImportMeta {
	readonly env: ImportMetaEnv;
}
