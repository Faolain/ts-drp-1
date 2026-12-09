import path from "path";
import { defineConfig } from "vite";
import { nodePolyfills } from "vite-plugin-node-polyfills";

export default defineConfig({
	base: process.env.VITE_BASE_PATH ?? "/",
	define: {
		"import.meta.env.VITE_RENDER_INFO_INTERVAL": process.env.VITE_RENDER_INFO_INTERVAL || 500,
	},
	build: {
		target: "esnext",
	},
	plugins: [nodePolyfills()],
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
