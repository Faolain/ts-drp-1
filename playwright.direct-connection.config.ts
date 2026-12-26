import { defineConfig, devices } from "@playwright/test";

const operators = [
	"16Uiu2HAmTY71bbCHtmYD3nvVKUGbk7NWqLBbPFNng4jhaXJHi3W5=fixture-operator-a",
	"16Uiu2HAmT72TapomemeWskZbmzd4hZcakAzYnTwLtbdsvdaSUvXU=fixture-operator-b",
];
const environment = {
	VITE_ALLOW_INSECURE_FIXTURE: "true",
	VITE_BOOTSTRAP_PEERS: "",
	VITE_ICE_SERVERS: process.env.VITE_ICE_SERVERS ?? "",
	VITE_ICE_TRANSPORT_POLICY: process.env.VITE_ICE_TRANSPORT_POLICY ?? "",
	VITE_MEMBERSHIP_INVITE: "grid-local-fixture-invite-0123456789",
	VITE_NETWORK_MODE: "modular",
	VITE_RELAY_OPERATOR_GROUPS: operators.join(","),
	VITE_RENDER_INFO_INTERVAL: "250",
	VITE_RENDEZVOUS_ENDPOINTS: ["primary", "secondary"]
		.map((name) => `http://127.0.0.1:4175/grid-registry/${name}`)
		.join(","),
	VITE_RENDEZVOUS_NAMESPACE: "drp-network:v1:ZGlyZWN0LWNvbm5lY3Rpb24tZml4dHVyZQ",
	VITE_ROUTING_ENDPOINTS: ["primary", "secondary"]
		.map((name) => `http://127.0.0.1:4175/fixture/grid-relays-success/${name}/`)
		.join(","),
};
const apps: readonly (readonly [string, number])[] = [
	["ts-drp-examples-canvas", 4180],
	["ts-drp-example-chat", 4181],
	["ts-drp-example-threejs-arena", 4182],
	["ts-drp-example-richtext-editor", 4183],
	["ts-drp-example-grid", 4184],
];
const server = { reuseExistingServer: false, timeout: 120_000 };

export default defineConfig({
	expect: { timeout: 30_000 },
	forbidOnly: Boolean(process.env.CI),
	fullyParallel: false,
	projects: [{ name: "chromium", use: { ...devices["Desktop Chrome"] } }],
	reporter: "line",
	retries: 0,
	testDir: "./tests",
	testMatch: /direct-connection\.pw\.ts/u,
	timeout: 240_000,
	use: { trace: "retain-on-failure" },
	webServer: [
		...apps.map(([name, port]) => ({
			...server,
			command: `pnpm --filter ${name} dev --host 127.0.0.1 --port ${port}`,
			env: environment,
			url: `http://127.0.0.1:${port}`,
		})),
		{
			...server,
			command: "pnpm --filter ts-drp-example-network-spike fixtures",
			env: { DRP_FIXTURE_ALLOWED_ORIGINS: apps.map(([, port]) => `http://127.0.0.1:${port}`).join(",") },
			url: "http://127.0.0.1:4175/fixture/grid-relays-success/primary/routing/v1/peers/test",
		},
		{
			...server,
			command: "pnpm --filter @ts-drp/network-spike grid:relay ../../configs/network-spike-relay.json 26000",
			url: "http://127.0.0.1:26000/health",
		},
		{
			...server,
			command:
				"pnpm --filter @ts-drp/network-spike grid:relay ../../configs/network-spike-relay-replacement.json 26002",
			url: "http://127.0.0.1:26002/health",
		},
	],
	workers: 1,
});
