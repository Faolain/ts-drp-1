import type { DRPNetworkNodeConfig, DRPNodeConfig } from "@ts-drp/types";

export interface BrowserNetworkEnv {
	readonly allowInsecureFixture?: string;
	readonly bootstrapPeers: string;
	readonly discoveryInterval: number;
	readonly enablePrometheusMetrics: boolean;
	/** VITE_ICE_SERVERS: a JSON array of STUN/TURN servers. Whatever is built into a web page is public. */
	readonly iceServers?: string;
	/** VITE_ICE_TRANSPORT_POLICY: "all" (the default) or "relay" (only through a TURN server). */
	readonly iceTransportPolicy?: string;
	readonly membershipInvite?: string;
	readonly networkMode?: string;
	readonly nostrRelays?: readonly string[];
	readonly nostrSecretKey?: string;
	readonly relayOperatorGroups?: string;
	readonly rendezvousEndpoints?: string;
	readonly rendezvousInvite?: string;
	readonly rendezvousNamespace?: string;
	readonly routingEndpoints?: string;
}

/**
 * @param environment - Parsed browser-example environment.
 * @returns Whether the example should use the modular network control plane.
 */
export function isModularNetworkEnv(environment: BrowserNetworkEnv): boolean {
	return (
		environment.networkMode === "modular" ||
		splitList(environment.rendezvousEndpoints).length > 0 ||
		normalizeList(environment.nostrRelays).length > 0
	);
}

/**
 * @param environment - Parsed browser-example environment.
 * @returns Whether explicit local-fixture security allowances are enabled.
 */
export function allowsInsecureNetworkFixture(environment: BrowserNetworkEnv): boolean {
	return parseExplicitBoolean(environment.allowInsecureFixture);
}

/**
 * Builds the browser modular-network configuration without reading global state.
 * Local plaintext and loopback permissions are omitted unless the fixture flag is explicitly true.
 * @param environment - Parsed browser-example environment.
 * @returns A fail-closed modular DRP node configuration.
 */
export function buildModularNetworkConfig(environment: BrowserNetworkEnv): DRPNodeConfig {
	const rendezvousEndpoints = splitList(environment.rendezvousEndpoints);
	const nostrRelays = normalizeList(environment.nostrRelays);
	const routingEndpoints = requiredList(environment.routingEndpoints, "VITE_ROUTING_ENDPOINTS");
	const namespace = requiredValue(environment.rendezvousNamespace, "VITE_RENDEZVOUS_NAMESPACE");
	const membershipInvite = requiredValue(environment.membershipInvite, "VITE_MEMBERSHIP_INVITE");
	const allowInsecureFixture = allowsInsecureNetworkFixture(environment);

	if (rendezvousEndpoints.length < 2 && nostrRelays.length === 0) {
		throw new Error("modular rendezvous requires at least two VITE_RENDEZVOUS_ENDPOINTS or one VITE_NOSTR_RELAYS URL");
	}
	if (membershipInvite.length < 16) {
		throw new Error("VITE_MEMBERSHIP_INVITE must contain at least 16 characters");
	}

	return {
		network_config: {
			bootstrap_peers: [],
			browser_metrics: true,
			...iceConfigFromEnv(environment),
			control_plane: {
				address_policy: {
					target: "browser",
					// Local fixtures advertise loopback AND private-LAN circuit addresses (the relay binds
					// to 127.0.0.1 and the host LAN IP), so the fixture must opt into all three; production
					// keeps them rejected. A record is dropped whole if ANY address is unsafe.
					...(allowInsecureFixture ? { allowInsecureWebSocket: true, allowLoopback: true, allowPrivate: true } : {}),
				},
				membership: {
					invite: { inviteToken: membershipInvite },
					mode: "invite",
				},
				peer_selection: { expected_replicas: 50 },
				recovery: {
					backend_cooldown_ms: 1_000,
					health_poll_interval_ms: 250,
					max_attempts: 3,
					parent_deadline_ms: 10_000,
					recovery_backoff_ms: 250,
					retry_delays_ms: [0, 250, 500],
					startup_grace_ms: 1_500,
				},
				relay_policy: {
					...(allowInsecureFixture
						? {}
						: {
								per_candidate_deadline_ms: 8_000,
								total_deadline_ms: 30_000,
							}),
					sources: { delegated_closest_peers: { enabled: true } },
					target_reservations: 1,
				},
				rendezvous: {
					cache: {
						enabled: true,
						key: `ts-drp:browser-network:${namespace}`,
						max: 64,
						persistence: "browser-local",
					},
					endpoints: rendezvousEndpoints,
					namespace,
					...(nostrRelays.length === 0
						? {}
						: {
								nostr: {
									relays: nostrRelays,
									...(environment.nostrSecretKey === undefined || environment.nostrSecretKey.trim() === ""
										? {}
										: { secret_key: environment.nostrSecretKey.trim() }),
								},
							}),
					publish: true,
					record_ttl_ms: 60_000,
					room_presence: { enabled: true },
					...(allowInsecureFixture ? { refresh_interval_ms: 1_000 } : {}),
					...(environment.rendezvousInvite === undefined || environment.rendezvousInvite.trim() === ""
						? {}
						: { invite: environment.rendezvousInvite.trim() }),
					...(allowInsecureFixture ? { allow_insecure_loopback_fixture: true } : {}),
				},
				rollout: {
					public_components: {
						delegated_routing: { enabled: true },
						public_relay_overflow: { enabled: true },
						public_rendezvous: { enabled: true },
					},
				},
				routing: {
					browser: {
						endpoints: routingEndpoints,
						limits: {
							maxAddressesPerPeer: 8,
							maxEndpoints: 4,
							maxResponseBytes: 65_536,
							maxResults: 8,
						},
						...(allowInsecureFixture
							? {
									allow_insecure_loopback_fixture: true,
									allow_single_endpoint_fixture: true,
								}
							: {}),
					},
				},
			},
		},
	};
}

/**
 * Selects the modular config when requested and otherwise preserves the legacy fixed-bootstrap path.
 * @param environment - Parsed browser-example environment.
 * @param metricsOrigin - Browser origin used only by legacy Prometheus push configuration.
 * @returns The selected DRP node configuration.
 */
export function getNetworkConfigFromEnv(environment: BrowserNetworkEnv, metricsOrigin?: string): DRPNodeConfig {
	if (isModularNetworkEnv(environment)) return buildModularNetworkConfig(environment);

	const { bootstrapPeers, discoveryInterval, enablePrometheusMetrics } = environment;
	const hasEnv = bootstrapPeers || discoveryInterval || enablePrometheusMetrics;
	const config: DRPNodeConfig = {
		network_config: {
			browser_metrics: true,
			...iceConfigFromEnv(environment),
			control_plane: { peer_selection: { expected_replicas: 50 } },
		},
	};

	if (!hasEnv) return config;

	if (bootstrapPeers) {
		config.network_config = {
			...config.network_config,
			bootstrap_peers: bootstrapPeers.split(","),
		};
	}

	if (discoveryInterval) {
		config.network_config = {
			...config.network_config,
			pubsub: {
				...config.network_config?.pubsub,
				peer_discovery_interval: discoveryInterval,
			},
		};
	}

	if (enablePrometheusMetrics) {
		config.network_config = {
			...config.network_config,
			pubsub: {
				...config.network_config?.pubsub,
				prometheus_metrics: true,
				...(metricsOrigin === undefined ? {} : { pushgateway_url: metricsOrigin }),
			},
		};
	}

	return config;
}

const ICE_SERVERS_FORMAT =
	'VITE_ICE_SERVERS must be a JSON array such as [{"urls":"turn:turn.example:3478","username":"u","credential":"c"}]';

/**
 * Reads the STUN/TURN servers of every example app. Without the variables nothing is set, and the
 * network keeps its own default. The network checks the URLs again when the node starts.
 * @param environment - Parsed browser-example environment.
 * @returns The network config's `webrtc` part, or an empty object.
 */
export function iceConfigFromEnv(environment: BrowserNetworkEnv): Pick<DRPNetworkNodeConfig, "webrtc"> {
	const text = environment.iceServers?.trim() ?? "";
	const policy = environment.iceTransportPolicy?.trim() ?? "";
	if (policy !== "" && policy !== "all" && policy !== "relay") {
		throw new Error('VITE_ICE_TRANSPORT_POLICY must be "all" or "relay"');
	}
	const servers = text === "" ? undefined : parseIceServers(text);
	if (policy === "relay" && servers?.some(isTurnServer) !== true) {
		throw new Error('VITE_ICE_TRANSPORT_POLICY "relay" needs a TURN server in VITE_ICE_SERVERS');
	}
	if (servers === undefined && policy === "") return {};
	return {
		webrtc: {
			...(servers === undefined ? {} : { ice_servers: servers }),
			...(policy === "" ? {} : { ice_transport_policy: policy }),
		},
	};
}

interface IceServer {
	readonly urls: string | readonly string[];
	readonly username?: string;
	readonly credential?: string;
}

// No error repeats the value: it holds credentials.
function parseIceServers(text: string): readonly IceServer[] {
	let value: unknown;
	try {
		value = JSON.parse(text);
	} catch {
		throw new Error(ICE_SERVERS_FORMAT);
	}
	if (!Array.isArray(value) || value.length === 0) throw new Error(ICE_SERVERS_FORMAT);
	if (value.length > 8) throw new Error("VITE_ICE_SERVERS may list at most 8 servers");
	return value.map((entry: unknown, index): IceServer => {
		const where = `VITE_ICE_SERVERS entry ${index + 1}`;
		if (typeof entry !== "object" || entry === null || Array.isArray(entry)) throw new Error(ICE_SERVERS_FORMAT);
		const { urls, username, credential, ...unknown } = entry as Record<string, unknown>;
		if (Object.keys(unknown).length > 0) throw new Error(`${where} may only have urls, username and credential`);
		const list: unknown[] = Array.isArray(urls) ? urls : [urls];
		if (list.length === 0 || list.length > 8 || !list.every(isIceUrl)) {
			throw new Error(`${where} needs 1 to 8 urls that start with stun:, stuns:, turn: or turns:`);
		}
		for (const secret of [username, credential]) {
			if (secret !== undefined && (typeof secret !== "string" || secret === "")) {
				throw new Error(`${where} has a username or credential that is not a non-empty string`);
			}
		}
		const server = entry as IceServer;
		if (isTurnServer(server) && (username === undefined || credential === undefined)) {
			throw new Error(`${where} is a TURN server and needs a username and a credential`);
		}
		return server;
	});
}

function isIceUrl(value: unknown): boolean {
	return (
		typeof value === "string" && /^(?:stuns?:[^/?#\s]+|turns?:[^/?#\s]+(?:\?transport=(?:udp|tcp))?)$/u.test(value)
	);
}

function isTurnServer({ urls }: IceServer): boolean {
	return (typeof urls === "string" ? [urls] : urls).some((url) => /^turns?:/u.test(url));
}

/**
 * @param value - Comma-separated relay operator assignments.
 * @returns Fixture relay operator groups keyed by peer ID.
 */
export function parseRelayOperatorGroups(value: string | undefined): ReadonlyMap<string, string> {
	const groups = new Map<string, string>();
	for (const entry of splitList(value)) {
		const separator = entry.indexOf("=");
		if (separator < 1 || separator === entry.length - 1) {
			throw new Error("VITE_RELAY_OPERATOR_GROUPS entries must use peerId=operatorGroup");
		}
		groups.set(entry.slice(0, separator).trim(), entry.slice(separator + 1).trim());
	}
	return groups;
}

function parseExplicitBoolean(value: string | undefined): boolean {
	return value === "true" || value === "1";
}

function requiredList(value: string | undefined, name: string): string[] {
	const values = splitList(value);
	if (values.length === 0) throw new Error(`${name} is required in modular network mode`);
	return values;
}

function requiredValue(value: string | undefined, name: string): string {
	const parsed = value?.trim();
	if (parsed === undefined || parsed === "") throw new Error(`${name} is required in modular network mode`);
	return parsed;
}

function splitList(value: string | undefined): string[] {
	return (
		value
			?.split(",")
			.map((entry) => entry.trim())
			.filter((entry) => entry.length > 0) ?? []
	);
}

function normalizeList(value: readonly string[] | undefined): string[] {
	return value?.map((entry) => entry.trim()).filter((entry) => entry.length > 0) ?? [];
}
