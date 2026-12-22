import path from "path";
import { defineConfig, type PreviewServer, type ViteDevServer } from "vite";
import { nodePolyfills } from "vite-plugin-node-polyfills";
import { type WebSocket, WebSocketServer } from "ws";

// Only the browsers retain game state and replay missed messages.
function attachRelay({ httpServer, middlewares }: ViteDevServer | PreviewServer): void {
	if (!httpServer) return;
	middlewares.use("/guild-relay", (request, response, next) => {
		if (request.method !== "HEAD") return next();
		response.setHeader("X-Grid-Relay", "1");
		response.end();
	});
	const peers = new Map<WebSocket, string>();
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

const trackS = process.env.GRID_TRACK_S_ONLY === "1";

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
		outDir: trackS ? ".track-s/dist" : "dist",
		rollupOptions: {
			input: trackS
				? path.resolve(__dirname, "guild-trade.html")
				: { index: path.resolve(__dirname, "index.html"), guildTrade: path.resolve(__dirname, "guild-trade.html") },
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
