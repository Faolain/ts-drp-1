import type { IncomingMessage } from "node:http";
import { createRequire } from "node:module";
import type { Duplex } from "node:stream";
import path from "path";
import { defineConfig, type PreviewServer, type ViteDevServer, type WebSocketClient } from "vite";
import { nodePolyfills } from "vite-plugin-node-polyfills";

// Share the workspace network fixture's ws installation. The relay has no game
// state or replay buffer. Only the two browsers can recover missed messages.
function attachRelay({ httpServer }: ViteDevServer | PreviewServer): void {
	if (!httpServer) return;
	type Peer = WebSocketClient["socket"];
	const peers = new Map<Peer, string>();
	const { WebSocketServer } = createRequire(path.resolve(__dirname, "../network-spike/package.json"))("ws") as {
		WebSocketServer: new (options: { noServer: boolean; maxPayload: number }) => {
			handleUpgrade(request: IncomingMessage, socket: Duplex, head: Buffer, connected: (peer: Peer) => void): void;
		};
	};
	const server = new WebSocketServer({ noServer: true, maxPayload: 1024 * 1024 });
	httpServer.on("upgrade", (request, socket, head) => {
		const room = request.url;
		if (!room?.match(/^\/guild-relay\/[a-zA-Z0-9-]{1,64}$/u)) return;
		if (
			request.headers.origin !== `http://${request.headers.host}` &&
			request.headers.origin !== `https://${request.headers.host}`
		) {
			socket.destroy();
			return;
		}
		server.handleUpgrade(request, socket, head, (peer) => {
			peers.set(peer, room);
			peer.on("close", () => peers.delete(peer));
			peer.on("error", () => peer.terminate());
			peer.on("message", (data) => {
				for (const [other, id] of peers) {
					if (other !== peer && id === room && other.readyState === 1) other.send(data);
				}
			});
		});
	});
}

export default defineConfig({
	base: process.env.VITE_BASE_PATH ?? "/",
	server: {
		proxy: {
			"/metrics": {
				target: "http://localhost:9091",
				changeOrigin: true,
			},
		},
	},
	define: {
		"import.meta.env.VITE_RENDER_INFO_INTERVAL": process.env.VITE_RENDER_INFO_INTERVAL || 1000,
		"import.meta.env.VITE_ENABLE_TRACING": process.env.VITE_ENABLE_TRACING || false,
		"import.meta.env.VITE_ENABLE_PROMETHEUS_METRICS": process.env.VITE_ENABLE_PROMETHEUS_METRICS || false,
	},
	build: {
		rollupOptions: {
			input: { index: path.resolve(__dirname, "index.html"), guildTrade: path.resolve(__dirname, "guild-trade.html") },
		},
		target: "esnext",
	},
	plugins: [
		nodePolyfills(),
		{ name: "grid-guild-relay", configureServer: attachRelay, configurePreviewServer: attachRelay },
	],
	// The opt-in room worker (src/zone-worker.ts) is a module worker.
	worker: { format: "es", plugins: () => [nodePolyfills()] },
	optimizeDeps: {
		exclude: ["@sqlite.org/sqlite-wasm"],
		esbuildOptions: {
			target: "esnext",
		},
	},
	resolve: {
		alias: {
			"vite-plugin-node-polyfills/shims/process": path.resolve(
				__dirname,
				"node_modules/vite-plugin-node-polyfills/shims/process"
			),
		},
	},
	test: {
		exclude: ["**/node_modules", "**/e2e"],
	},
});
