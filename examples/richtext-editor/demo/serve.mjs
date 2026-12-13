/* eslint-disable @typescript-eslint/explicit-function-return-type */
// One-command local Live Browser Rich-Text Editor demo on the ts-drp v3 golden path.
//
// Stands up the full modular ts-drp v3 stack on localhost:
// - Dual rendezvous registries + delegated routing fixture server (port 4175)
// - Two operator-diverse Circuit Relay v2 relays (ports 51000 & 51002)
// - Vite dev server hosting examples/richtext-editor (port 4183)
//
// Usage (from repo root): pnpm --filter ts-drp-example-richtext-editor demo
// Stop with Ctrl+C.
import { spawn } from "node:child_process";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");

const RELAY_A = "16Uiu2HAmTY71bbCHtmYD3nvVKUGbk7NWqLBbPFNng4jhaXJHi3W5";
const RELAY_B = "16Uiu2HAmT72TapomemeWskZbmzd4hZcakAzYnTwLtbdsvdaSUvXU";

const fixtureEnv = {
	...process.env,
	DRP_FIXTURE_ALLOWED_ORIGINS: "http://127.0.0.1:4183,http://localhost:4183,http://127.0.0.1:4174",
};

const editorEnv = {
	...process.env,
	VITE_ALLOW_INSECURE_FIXTURE: "true",
	VITE_BOOTSTRAP_PEERS: "",
	VITE_NETWORK_MODE: "modular",
	VITE_MEMBERSHIP_INVITE: "grid-local-fixture-invite-0123456789",
	VITE_RENDEZVOUS_NAMESPACE: "drp-network:v1:cmljaHRleHQtZWRpdG9yLWxvY2FsLWRlbW8",
	VITE_RENDEZVOUS_ENDPOINTS: [
		"http://127.0.0.1:4175/grid-registry/primary",
		"http://127.0.0.1:4175/grid-registry/secondary",
	].join(","),
	VITE_ROUTING_ENDPOINTS: [
		"http://127.0.0.1:4175/fixture/grid-relays-success/primary/",
		"http://127.0.0.1:4175/fixture/grid-relays-success/secondary/",
	].join(","),
	VITE_RELAY_OPERATOR_GROUPS: [`${RELAY_A}=demo-operator-a`, `${RELAY_B}=demo-operator-b`].join(","),
	VITE_RENDER_INFO_INTERVAL: "250",
};

const processes = [
	{
		name: "registries+routing",
		command: "pnpm --filter ts-drp-example-network-spike fixtures",
		env: fixtureEnv,
	},
	{
		name: "relay-a",
		command: "pnpm --filter @ts-drp/network-spike grid:relay ../../configs/network-spike-relay.json 51000",
	},
	{
		name: "relay-b",
		command: "pnpm --filter @ts-drp/network-spike grid:relay ../../configs/network-spike-relay-replacement.json 51002",
	},
	{
		name: "richtext-editor",
		command: "pnpm --filter ts-drp-example-richtext-editor dev --host 127.0.0.1 --port 4183",
		env: editorEnv,
	},
];

const children = [];
let shuttingDown = false;

function shutdown(code = 0) {
	if (shuttingDown) return;
	shuttingDown = true;
	process.stdout.write("\n[richtext-editor-demo] shutting down...\n");
	for (const child of children) {
		try {
			child.kill("SIGTERM");
		} catch {
			// Process already exited.
		}
	}
	setTimeout(() => process.exit(code), 500);
}

for (const { name, command, env } of processes) {
	const child = spawn(command, { cwd: repoRoot, env: env ?? process.env, shell: true });
	children.push(child);
	const prefix = `[${name}] `;
	child.stdout.on("data", (chunk) => process.stdout.write(prefix + String(chunk).replace(/\n(?!$)/gu, `\n${prefix}`)));
	child.stderr.on("data", (chunk) => process.stderr.write(prefix + String(chunk).replace(/\n(?!$)/gu, `\n${prefix}`)));
	child.on("exit", (code) => {
		if (!shuttingDown) {
			process.stderr.write(`[richtext-editor-demo] "${name}" exited (code ${code ?? "?"}) — stopping demo.\n`);
			shutdown(1);
		}
	});
}

process.on("SIGINT", () => shutdown(0));
process.on("SIGTERM", () => shutdown(0));

setTimeout(() => {
	if (shuttingDown) return;
	process.stdout.write(
		[
			"",
			"────────────────────────────────────────────────────────────────────",
			"  ts-drp v3 Live Collaborative Rich-Text Editor is starting!",
			"  Open this URL in TWO browser tabs (Creator & Member):",
			"",
			"      http://127.0.0.1:4183",
			"",
			"  Quick 2-tab setup:",
			"    1. In Tab 2 (Member): click 'Copy' next to Your Enrollment.",
			"    2. In Tab 1 (Creator): paste Member Enrollment & click 'Create'.",
			"    3. In Tab 1 (Creator): click 'Copy Invite'.",
			"    4. In Tab 2 (Member): paste Invite & click 'Join'.",
			"",
			"  Features showcased live:",
			"    • v3-richtext.v1 YATA/RGA + all 7 Peritext marks",
			"    • @ts-drp/ephemeral v4 compact cursors (47-56 B wire frames)",
			"    • Tombstone N -> 0 hard epoch compaction + opfs-sqlite-strict",
			"    • Live Host Migration (+ Backup 1/2, Quorum, BFT, Handoff)",
			"    • Phase 7a/7c columnar version history & DEK key erasure",
			"  Ctrl+C to stop all servers.",
			"────────────────────────────────────────────────────────────────────",
			"",
		].join("\n")
	);
}, 3_500);
