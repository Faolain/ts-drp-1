import path from "node:path";
import { defineConfig } from "vite";
import { nodePolyfills } from "vite-plugin-node-polyfills";

export default defineConfig({
	base: process.env.VITE_BASE_PATH ?? "/",
	build: {
		target: "esnext",
	},
	plugins: [nodePolyfills()],
	// The room worker (src/canvas-worker.ts) is a module worker.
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
});
