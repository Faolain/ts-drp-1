import type { DRPNodeConfig } from "@ts-drp/types";
import { describe, expect, it } from "vitest";

import {
	type BrowserNetworkEnv,
	getNetworkConfigFromEnv,
	iceConfigFromEnv,
} from "../examples/browser-network/src/config.js";
import { readBrowserNetworkEnv } from "../examples/browser-network/src/env.js";
import { getNetworkConfigFromEnv as getGridNetworkConfigFromEnv } from "../examples/grid/src/network-config.js";
import { getRichTextNetworkConfigFromEnv } from "../examples/richtext-editor/src/network-config.js";
import { getArenaNetworkConfigFromEnv } from "../examples/threejs-arena/src/network-config.js";
import { v3RoomWorkerNodeConfig } from "../examples/v3-room/src/worker.js";

const productionEnvironment: BrowserNetworkEnv = {
	bootstrapPeers: "",
	discoveryInterval: 0,
	enablePrometheusMetrics: false,
	membershipInvite: "browser-network-fixture-invite",
	networkMode: "modular",
	nostrRelays: ["wss://relay.example"],
	rendezvousNamespace: `drp-network:v1:${"b".repeat(43)}`,
	routingEndpoints: "https://routing-a.example/,https://routing-b.example/",
};

describe("STUN/TURN servers of the example apps", () => {
	const turn = { urls: ["turn:turn.example:3478?transport=udp"], username: "user", credential: "secret-value" };
	const stun = { urls: "stun:stun.example:3478" };
	const legacyEnvironment: BrowserNetworkEnv = { ...productionEnvironment, networkMode: undefined, nostrRelays: [] };
	const read = (
		variables: Readonly<Record<string, string | undefined>>,
		base = productionEnvironment
	): BrowserNetworkEnv => {
		const { iceServers, iceTransportPolicy } = readBrowserNetworkEnv(variables);
		return { ...base, iceServers, iceTransportPolicy };
	};
	const configured: readonly (readonly [string, (environment: BrowserNetworkEnv) => DRPNodeConfig])[] = [
		["Chat and Canvas", (environment): DRPNodeConfig => getNetworkConfigFromEnv(environment)],
		["Grid", (environment): DRPNodeConfig => getGridNetworkConfigFromEnv(environment)],
		["Arena", (environment): DRPNodeConfig => getArenaNetworkConfigFromEnv(environment)],
		["rich text", (environment): DRPNodeConfig => getRichTextNetworkConfigFromEnv(environment)],
	];

	it.each(configured)(
		"reach the network of %s in both network modes, and nothing is set by default",
		(_app, config) => {
			for (const base of [productionEnvironment, legacyEnvironment]) {
				for (const empty of [{}, { VITE_ICE_SERVERS: "", VITE_ICE_TRANSPORT_POLICY: " " }]) {
					expect(config(read(empty, base)).network_config).not.toHaveProperty("webrtc");
				}
				expect(config(read({ VITE_ICE_SERVERS: JSON.stringify([stun, turn]) }, base)).network_config?.webrtc).toEqual({
					ice_servers: [stun, turn],
				});
				expect(
					config(read({ VITE_ICE_SERVERS: JSON.stringify([turn]), VITE_ICE_TRANSPORT_POLICY: "relay" }, base))
						.network_config?.webrtc
				).toEqual({ ice_servers: [turn], ice_transport_policy: "relay" });
			}
		}
	);

	it("stay in the config of a room worker's node", () => {
		const config = getNetworkConfigFromEnv(read({ VITE_ICE_SERVERS: JSON.stringify([turn]) }));
		const storage = {
			getItem: (): null => null,
			setItem: (): void => undefined,
			removeItem: (): void => undefined,
		};
		expect(v3RoomWorkerNodeConfig(config, { seed: "seed" }, storage).network_config?.webrtc).toEqual({
			ice_servers: [turn],
		});
	});

	it.each([
		["turn:turn.example", /JSON array/u],
		["{}", /JSON array/u],
		["[]", /JSON array/u],
		["[null]", /JSON array/u],
		[JSON.stringify(Array(9).fill(stun)), /at most 8/u],
		[JSON.stringify([{ ...stun, credentials: "secret-value" }]), /entry 1 may only have/u],
		[JSON.stringify([stun, {}]), /entry 2 needs 1 to 8 urls/u],
		[JSON.stringify([{ urls: "https://turn.example" }]), /entry 1 needs 1 to 8 urls/u],
		[JSON.stringify([{ urls: "turn:turn.example", username: "user" }]), /needs a username and a credential/u],
		[JSON.stringify([{ ...turn, username: 7, credential: "secret-value" }]), /not a non-empty string/u],
	])("refuse %s without repeating a credential", (value, message) => {
		const environment = read({ VITE_ICE_SERVERS: value });
		expect(() => getNetworkConfigFromEnv(environment)).toThrow(message);
		expect(() => getNetworkConfigFromEnv(environment)).not.toThrow(/secret-value/u);
	});

	it("refuse an unknown policy, and a relay-only policy without a TURN server", () => {
		expect(() => iceConfigFromEnv(read({ VITE_ICE_TRANSPORT_POLICY: "turn" }))).toThrow(/"all" or "relay"/u);
		for (const servers of [{}, { VITE_ICE_SERVERS: JSON.stringify([stun]) }]) {
			expect(() => iceConfigFromEnv(read({ ...servers, VITE_ICE_TRANSPORT_POLICY: "relay" }))).toThrow(
				/needs a TURN server/u
			);
		}
	});
});
