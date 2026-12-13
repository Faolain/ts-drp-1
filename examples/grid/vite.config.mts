import path from "path";
import { defineConfig } from "vite";
import { nodePolyfills } from "vite-plugin-node-polyfills";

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
		target: "esnext",
	},
	plugins: [nodePolyfills()],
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
