import {
	allowsInsecureNetworkFixture,
	type BrowserNetworkEnv,
	buildModularNetworkConfig,
	iceConfigFromEnv,
	isModularNetworkEnv,
	parseRelayOperatorGroups,
} from "@ts-drp/example-browser-network/config";
import type { DRPNodeConfig } from "@ts-drp/types";

export { allowsInsecureNetworkFixture, buildModularNetworkConfig, isModularNetworkEnv, parseRelayOperatorGroups };

export interface ArenaNetworkEnv extends BrowserNetworkEnv {
	readonly bootstrapPeers: string;
	readonly discoveryInterval: number;
}

/**
 * Selects the modular browser network configuration when configured, or falls back to bootstrap peers.
 * @param environment - Parsed arena environment.
 * @returns The selected DRPNodeConfig.
 */
export function getArenaNetworkConfigFromEnv(environment: ArenaNetworkEnv): DRPNodeConfig {
	if (isModularNetworkEnv(environment)) return buildModularNetworkConfig(environment);

	const config: DRPNodeConfig = {
		network_config: {
			browser_metrics: false,
			...iceConfigFromEnv(environment),
			control_plane: { peer_selection: { expected_replicas: 50 } },
		},
	};

	if (environment.bootstrapPeers) {
		config.network_config = {
			...config.network_config,
			bootstrap_peers: environment.bootstrapPeers.split(","),
		};
	}

	if (environment.discoveryInterval > 0) {
		config.network_config = {
			...config.network_config,
			pubsub: {
				...config.network_config?.pubsub,
				peer_discovery_interval: environment.discoveryInterval,
			},
		};
	}

	return config;
}
